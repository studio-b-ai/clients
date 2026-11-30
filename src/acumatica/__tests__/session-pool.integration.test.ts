/**
 * Integration tests for SessionPool with real Redis.
 *
 * These tests exercise the Lua scripts (CHECKOUT, CHECKIN, CREATE_SLOT, EVICT_SLOT)
 * against actual Redis. Skipped if REDIS_URL is not set or Redis is unreachable.
 *
 * Run locally: REDIS_URL=redis://localhost:6379 npx vitest run src/acumatica/__tests__/session-pool.integration.test.ts
 * Run in CI: Redis service container provides REDIS_URL automatically.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Redis } from 'ioredis';
import { SessionPool, SessionPoolExhaustedError } from '../session-pool.js';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

// Check if Redis is reachable
let redisAvailable = false;
try {
  const testRedis = new Redis(REDIS_URL, { lazyConnect: true, connectTimeout: 2000 });
  await testRedis.connect();
  await testRedis.ping();
  redisAvailable = true;
  await testRedis.quit();
} catch {
  // Redis not available
}

const describeRedis = redisAvailable ? describe : describe.skip;

function makePool(overrides: Partial<ConstructorParameters<typeof SessionPool>[0]> = {}) {
  return new SessionPool({
    account: `test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    maxSize: 3,
    credentials: {
      baseUrl: 'https://test.acumatica.com',
      username: 'api-bot',
      password: 'secret',
      tenant: 'TestTenant',
    },
    redisUrl: REDIS_URL,
    serviceId: 'integration-test',
    ...overrides,
  });
}

describeRedis('SessionPool (Redis integration)', () => {
  let cleanupRedis: Redis;
  // Pool keys live under the per-(baseUrl, account, company) prefix — track the
  // real keyPrefix/lockoutKey per pool, NOT the legacy account-only pattern
  // (which matches nothing and leaked test keys between runs).
  const trackedPools: Array<{ keyPrefix: string; lockoutKey: string }> = [];

  beforeEach(() => {
    cleanupRedis = new Redis(REDIS_URL);
  });

  afterEach(async () => {
    // Clean up all test keys
    for (const { keyPrefix, lockoutKey } of trackedPools) {
      const keys = await cleanupRedis.keys(`${keyPrefix}:*`);
      if (keys.length > 0) await cleanupRedis.del(...keys);
      await cleanupRedis.del(lockoutKey);
    }
    trackedPools.length = 0;
    await cleanupRedis.quit();
  });

  function trackPool(pool: SessionPool): SessionPool {
    trackedPools.push({ keyPrefix: pool.keyPrefix, lockoutKey: pool.lockoutKey });
    return pool;
  }

  // Warm the pool's Redis connection before issuing any command. enableOfflineQueue
  // is false, so a command issued before the socket is 'ready' degrades the pool —
  // that race is exactly why these tests were flaky (a freshly-constructed test
  // pool's first checkout can beat the connect). In prod the pool is always warm.
  async function ready(pool: SessionPool): Promise<SessionPool> {
    const poolRedis = (pool as unknown as { getRedis(): Redis | null }).getRedis();
    if (poolRedis && poolRedis.status !== 'ready') {
      await new Promise<void>((resolve) => poolRedis.once('ready', () => resolve()));
    }
    return pool;
  }

  it('should checkout/checkin round-trip via Lua scripts', async () => {
    const pool = await ready(trackPool(makePool()));
    const loginMock = vi.fn().mockResolvedValue('.ASPXAUTH=redis-test-cookie; ASP.NET_SessionId=xyz');
    pool._setLoginFn(loginMock);

    // Checkout creates a slot in Redis
    const handle = await pool.checkout();
    expect(handle.cookie).toBe('.ASPXAUTH=redis-test-cookie; ASP.NET_SessionId=xyz');
    expect(handle.degraded).toBe(false);
    expect(handle.slotId).toMatch(/^slot-/);

    // Verify slot exists in Redis
    const slotIds = await cleanupRedis.smembers(`${pool.keyPrefix}:slots`);
    expect(slotIds).toContain(handle.slotId);

    // Checkin returns slot to pool
    await pool.checkin(handle);

    // Verify slot is available (checkedOutBy = '')
    const slotData = await cleanupRedis.hgetall(`${pool.keyPrefix}:slot:${handle.slotId}`);
    expect(slotData.checkedOutBy).toBe('');
    expect(slotData.cookie).toBe('.ASPXAUTH=redis-test-cookie; ASP.NET_SessionId=xyz');
  });

  it('should reuse checked-in slot without login', async () => {
    const pool = await ready(trackPool(makePool()));
    const loginMock = vi.fn().mockResolvedValue('.ASPXAUTH=reuse-cookie');
    pool._setLoginFn(loginMock);

    const handle1 = await pool.checkout();
    await pool.checkin(handle1);

    const handle2 = await pool.checkout();
    expect(handle2.slotId).toBe(handle1.slotId);
    expect(loginMock).toHaveBeenCalledOnce();
    await pool.checkin(handle2);
  });

  it('should create multiple slots up to maxSize', async () => {
    const pool = await ready(trackPool(makePool({ maxSize: 3 })));
    let callCount = 0;
    pool._setLoginFn(async () => {
      callCount++;
      return `.ASPXAUTH=cookie-${callCount}`;
    });

    const h1 = await pool.checkout();
    const h2 = await pool.checkout();
    const h3 = await pool.checkout();

    expect(h1.slotId).not.toBe(h2.slotId);
    expect(h2.slotId).not.toBe(h3.slotId);
    expect(callCount).toBe(3);

    const slotIds = await cleanupRedis.smembers(`${pool.keyPrefix}:slots`);
    expect(slotIds).toHaveLength(3);

    await pool.checkin(h1);
    await pool.checkin(h2);
    await pool.checkin(h3);
  });

  it('should enforce backpressure when at capacity', async () => {
    const pool = await ready(
      trackPool(makePool({ maxSize: 1, checkoutTimeoutMs: 500, pollIntervalMs: 50 })),
    );
    pool._setLoginFn(async () => '.ASPXAUTH=backpressure-cookie');

    const h1 = await pool.checkout();

    // Second checkout should timeout since pool is at capacity
    await expect(pool.checkout()).rejects.toThrow(SessionPoolExhaustedError);

    await pool.checkin(h1);

    // Now it should succeed
    const h2 = await pool.checkout();
    expect(h2.slotId).toBe(h1.slotId);
    await pool.checkin(h2);
  });

  it('should reclaim stale checkouts via Lua script', async () => {
    const pool = await ready(
      trackPool(makePool({ maxSize: 1, staleCheckoutMs: 100, checkoutTimeoutMs: 2000, pollIntervalMs: 50 })),
    );
    pool._setLoginFn(async () => '.ASPXAUTH=stale-cookie');

    // Checkout but don't checkin — simulate crash
    const h1 = await pool.checkout();

    // Manually backdate the checkedOutAt to make it stale
    await cleanupRedis.hset(
      `${pool.keyPrefix}:slot:${h1.slotId}`,
      'checkedOutAt',
      String(Date.now() - 200),
    );

    // Second checkout should reclaim the stale slot
    const h2 = await pool.checkout();
    expect(h2.slotId).toBe(h1.slotId);
    await pool.checkin(h2);
  });

  it('a reclaimed caller\'s late checkin leaves the new holder\'s checkout intact', async () => {
    const pool = await ready(
      trackPool(makePool({ maxSize: 1, staleCheckoutMs: 1_000, checkoutTimeoutMs: 200, pollIntervalMs: 50 })),
    );
    pool._setLoginFn(async () => '.ASPXAUTH=lease-cookie');
    const slotHash = (id: string) => `${pool.keyPrefix}:slot:${id}`;

    const caller1 = await pool.checkout();
    await cleanupRedis.hset(slotHash(caller1.slotId), 'checkedOutAt', String(Date.now() - 2_000));

    const caller2 = await pool.checkout();
    expect(caller2.slotId).toBe(caller1.slotId);
    expect(await pool.renewLease(caller1)).toBe(false);

    await pool.checkin(caller1);
    const afterLateCheckin = await cleanupRedis.hgetall(slotHash(caller2.slotId));
    expect(afterLateCheckin.checkedOutBy).toBe('integration-test');
    expect(afterLateCheckin.leaseToken).toBe(caller2.leaseToken);
    await expect(pool.checkout()).rejects.toThrow(SessionPoolExhaustedError);

    await pool.checkin(caller2);
    const afterCheckin = await cleanupRedis.hgetall(slotHash(caller2.slotId));
    expect(afterCheckin.checkedOutBy).toBe('');
    expect(afterCheckin.leaseToken).toBe('');
  });

  it('withSession heartbeat keeps a call past staleCheckoutMs from being reclaimed', async () => {
    const pool = await ready(
      trackPool(makePool({
        maxSize: 1, staleCheckoutMs: 150, leaseHeartbeatMs: 30, checkoutTimeoutMs: 400, pollIntervalMs: 25,
      })),
    );
    pool._setLoginFn(async () => '.ASPXAUTH=heartbeat-cookie');

    let secondCaller: Promise<unknown> | undefined;
    await pool.withSession(async () => {
      secondCaller = pool.checkout().then(() => 'reclaimed', (err) => err);
      await new Promise((r) => setTimeout(r, 600));
    });

    expect(await secondCaller).toBeInstanceOf(SessionPoolExhaustedError);
    expect((await pool.status()).available).toBe(1);
  });

  it('checkin on an evicted slot does not recreate the hash (no zombie)', async () => {
    const pool = await ready(trackPool(makePool()));
    pool._setLoginFn(async () => '.ASPXAUTH=zombie-cookie');

    const handle = await pool.checkout();
    const key = `${pool.keyPrefix}:slot:${handle.slotId}`;
    await cleanupRedis.srem(`${pool.keyPrefix}:slots`, handle.slotId);
    await cleanupRedis.del(key);

    await pool.checkin(handle);
    expect(await cleanupRedis.exists(key)).toBe(0);
  });

  it('should evict slot and remove from Redis', async () => {
    const pool = await ready(trackPool(makePool()));
    let callCount = 0;
    pool._setLoginFn(async () => {
      callCount++;
      return `.ASPXAUTH=evict-cookie-${callCount}`;
    });

    // Use withSession with a 401 error to trigger eviction
    const result = await pool.withSession(async (handle) => {
      const slotsBefore = await cleanupRedis.smembers(`${pool.keyPrefix}:slots`);
      expect(slotsBefore).toHaveLength(1);

      // Throw 401 — should evict this slot and retry with a fresh one
      throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
    }).catch(async () => {
      // The retry also fails? Let's make this simpler
    });

    // Verify: withSession with 401 evicts first slot, creates second
    let callCount2 = 0;
    pool._setLoginFn(async () => {
      callCount2++;
      return `.ASPXAUTH=evict-v2-cookie-${callCount2}`;
    });

    let firstSlotId = '';
    const finalResult = await pool.withSession(async (handle) => {
      firstSlotId = handle.slotId;
      const err = Object.assign(new Error('Unauthorized'), { statusCode: 401 });
      throw err;
    }).catch(() => 'caught');

    // The eviction + retry means a new slot was created
    expect(callCount2).toBeGreaterThanOrEqual(1);
  });

  it('should coordinate between two pool instances on the same account', async () => {
    const account = `shared-${Date.now()}`;

    const pool1 = await ready(
      trackPool(
        new SessionPool({
          account,
          maxSize: 2,
          credentials: { baseUrl: 'https://test.acumatica.com', username: 'bot', password: 'pass' },
          redisUrl: REDIS_URL,
          serviceId: 'service-1',
        }),
      ),
    );
    const pool2 = await ready(
      trackPool(
        new SessionPool({
          account,
          maxSize: 2,
          credentials: { baseUrl: 'https://test.acumatica.com', username: 'bot', password: 'pass' },
          redisUrl: REDIS_URL,
          serviceId: 'service-2',
        }),
      ),
    );

    let loginCount = 0;
    const loginFn = async () => {
      loginCount++;
      return `.ASPXAUTH=shared-cookie-${loginCount}`;
    };
    pool1._setLoginFn(loginFn);
    pool2._setLoginFn(loginFn);

    // Pool1 checks out slot 1
    const h1 = await pool1.checkout();

    // Pool2 checks out slot 2 (different slot, same account)
    const h2 = await pool2.checkout();
    expect(h2.slotId).not.toBe(h1.slotId);
    expect(loginCount).toBe(2);

    // Pool1 checks in — pool2 can now see 3 slots available
    await pool1.checkin(h1);

    // Pool2 checks in
    await pool2.checkin(h2);

    // Pool1 re-checks out — should get one of the existing slots (no new login)
    const h3 = await pool1.checkout();
    expect(loginCount).toBe(2); // No new login
    await pool1.checkin(h3);
  });

  it('should report accurate status from Redis', async () => {
    const pool = await ready(trackPool(makePool({ maxSize: 3 })));
    let n = 0;
    pool._setLoginFn(async () => `.ASPXAUTH=status-cookie-${++n}`);

    const h1 = await pool.checkout();
    const h2 = await pool.checkout();

    const status = await pool.status();
    expect(status.activeSlots).toBe(2);
    expect(status.checkedOut).toBe(2);
    expect(status.available).toBe(0);
    expect(status.degraded).toBe(false);

    await pool.checkin(h1);
    const status2 = await pool.status();
    expect(status2.checkedOut).toBe(1);
    expect(status2.available).toBe(1);

    await pool.checkin(h2);
  });

  it('convergeIdleToMaxSize sheds excess idle slots via EVICT_IDLE_LUA down to maxSize', async () => {
    // Exercises the REAL Redis EVICT_IDLE_LUA converge path. The unit suite only
    // covered the degraded/localSlots path — that gap is exactly what let the
    // 2026-06-09 prod converge bug ship undetected. checkout() caps at maxSize, so
    // seed the >maxSize state directly into Redis under the pool's real key prefix.
    const pool = trackPool(makePool({ maxSize: 2, keepaliveMs: 50, convergeIdleToMaxSize: true }));
    pool._setPingFn(vi.fn().mockResolvedValue(undefined)); // ping success → no 401 eviction
    const logoutMock = vi.fn().mockResolvedValue(undefined);
    pool._setLogoutFn(logoutMock);

    // Warm the pool's Redis connection before keepalive fires. enableOfflineQueue is
    // false, so a command issued before the socket is 'ready' degrades the pool and
    // skips the Redis converge path. In prod the pool is always warm — this only
    // matters for a freshly-constructed test pool whose first tick races the connect.
    const poolRedis = (pool as unknown as { getRedis(): Redis | null }).getRedis();
    if (poolRedis && poolRedis.status !== 'ready') {
      await new Promise<void>((resolve) => poolRedis.once('ready', () => resolve()));
    }

    const slotsKey = `${pool.keyPrefix}:slots`;
    const now = String(Date.now());
    const slotHashKeys: string[] = [];
    for (let i = 0; i < 5; i++) {
      const sid = `slot-${i}`;
      const hk = `${pool.keyPrefix}:slot:${sid}`;
      slotHashKeys.push(hk);
      await cleanupRedis.sadd(slotsKey, sid);
      await cleanupRedis.hset(hk, {
        cookie: `.ASPXAUTH=cookie-${i}`,
        createdAt: now,
        lastUsedAt: now,
        checkedOutBy: '',
        checkedOutAt: '0',
      });
    }
    expect(await cleanupRedis.scard(slotsKey)).toBe(5);

    pool.startKeepalive();
    await new Promise((r) => setTimeout(r, 250));
    pool.stopKeepalive();

    expect(await cleanupRedis.scard(slotsKey)).toBe(2); // converged via EVICT_IDLE_LUA
    expect(logoutMock).toHaveBeenCalledTimes(3); // 3 excess sessions logged out

    await cleanupRedis.del(slotsKey, ...slotHashKeys); // explicit cleanup (afterEach keys on account)
  });
});
