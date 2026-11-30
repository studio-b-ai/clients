/**
 * Tests for the session-pool orphan-slot leak fixes (v1.2.0).
 *
 * Root cause: withSession's outer finally called checkin() on an evicted slot.
 * CHECKIN_LUA uses HSET which creates the key even if DEL'd, producing a zombie
 * hash with no cookie and not in the :slots set. Observed in production as ~89
 * permanent Redis keys (2026-06-04).
 *
 * Three fixes:
 *   1. withSession skips checkin for evicted handles (_evictedSlotIds guard)
 *   2. CREATE_SLOT_LUA sets a defensive TTL on every slot hash; CHECKOUT_LUA
 *      and CHECKIN_LUA refresh the TTL on every touch so active long-lived
 *      slots are never expired by Redis while still in use (codex P1 fix).
 *   3. reapOrphanSlots sweeps cookieless, not-in-set, stale hashes
 *
 * Rule #46/#223: tests invoke the REAL functions and use a fake-Redis harness
 * that captures actual Redis ops, not mockResolvedValue-as-assertion.
 */

import { describe, it, expect, vi } from 'vitest';
import { SessionPool } from '../session-pool.js';
import { makeFakeRedis } from './fake-pool-redis.js';

// ---------------------------------------------------------------------------
// Pool factory
// ---------------------------------------------------------------------------

function makePool(
  fakeRedis: ReturnType<typeof makeFakeRedis>,
  overrides: Partial<ConstructorParameters<typeof SessionPool>[0]> = {},
) {
  const pool = new SessionPool({
    account: 'api-bot',
    maxSize: 3,
    credentials: {
      baseUrl: 'https://test.acumatica.com',
      username: 'api-bot',
      password: 'secret',
      tenant: 'TestTenant',
    },
    redisUrl: 'redis://localhost:6379',
    serviceId: 'test-service',
    staleCheckoutMs: 1000,
    slotTtlMs: 7_200_000, // 2h
    ...overrides,
  });
  // Inject fake Redis
  (pool as unknown as Record<string, unknown>)['redis'] = fakeRedis;
  return pool;
}

// ---------------------------------------------------------------------------
// Fix 1: withSession does NOT leave an orphan after 401 eviction
// ---------------------------------------------------------------------------

describe('Fix 1 — withSession skips checkin for evicted handles (401 retry)', () => {
  it('does NOT call CHECKIN on the evicted slot ID after a 401 eviction', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis);
    pool._setLoginFn(vi.fn().mockResolvedValue('.ASPXAUTH=cookie1'));

    let capturedSlotId = '';
    let call = 0;
    const result = await pool.withSession(async (handle) => {
      call++;
      if (call === 1) {
        capturedSlotId = handle.slotId;
        throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
      }
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(call).toBe(2);

    const evictedSlotKey = `${pool.keyPrefix}:slot:${capturedSlotId}`;

    // CHECKIN must NOT have fired on the evicted slot key after eviction
    const checkinAfterEvict = redis._ops.filter(
      (op) => op.op === 'CHECKIN' && op.key === evictedSlotKey,
    );
    expect(checkinAfterEvict).toHaveLength(0);

    // EVICT must have fired for that slot
    const evictOps = redis._ops.filter(
      (op) => op.op === 'EVICT' && op.key === evictedSlotKey,
    );
    expect(evictOps.length).toBeGreaterThan(0);

    // The evicted slot hash must NOT exist in the store
    expect(redis._store.has(evictedSlotKey)).toBe(false);
  });

  it('_evictedSlotIds is cleared after withSession completes', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis);
    pool._setLoginFn(vi.fn().mockResolvedValue('.ASPXAUTH=cookie'));

    let call = 0;
    await pool.withSession(async () => {
      call++;
      if (call === 1) throw Object.assign(new Error('401'), { statusCode: 401 });
      return 'ok';
    });

    expect(pool._evictedSlotIds.size).toBe(0);
  });

  it('normal (non-401) withSession still calls checkin on the handle', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis);
    pool._setLoginFn(vi.fn().mockResolvedValue('.ASPXAUTH=cookie'));

    let capturedSlotId = '';
    await pool.withSession(async (handle) => {
      capturedSlotId = handle.slotId;
      return 'ok';
    });

    const slotKey = `${pool.keyPrefix}:slot:${capturedSlotId}`;
    const checkinOps = redis._ops.filter((op) => op.op === 'CHECKIN' && op.key === slotKey);
    expect(checkinOps.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Fix 2: slot hashes get a defensive TTL refreshed on every touch
// ---------------------------------------------------------------------------

describe('Fix 2 — slot hash gets a defensive TTL on creation and refresh on touch', () => {
  it('a non-zero slotTtlMs causes EXPIRE on CREATE_SLOT', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis, { slotTtlMs: 3_600_000 }); // 1h
    pool._setLoginFn(vi.fn().mockResolvedValue('.ASPXAUTH=abc'));

    const handle = await pool.checkout();
    await pool.checkin(handle);

    const slotHashKey = `${pool.keyPrefix}:slot:${handle.slotId}`;
    // EXPIRE fired at least once (at create + at checkin)
    const expireOps = redis._ops.filter((op) => op.op === 'EXPIRE' && op.key === slotHashKey);
    expect(expireOps.length).toBeGreaterThan(0);

    // TTL value should be 3600 seconds (1h)
    const ttl = redis._ttls.get(slotHashKey);
    expect(ttl).toBe(3600);
  });

  it('slotTtlMs=0 disables the TTL (no EXPIRE call on slot hash)', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis, { slotTtlMs: 0 });
    pool._setLoginFn(vi.fn().mockResolvedValue('.ASPXAUTH=abc'));

    const handle = await pool.checkout();
    await pool.checkin(handle);

    const slotHashKey = `${pool.keyPrefix}:slot:${handle.slotId}`;
    const expireOps = redis._ops.filter((op) => op.op === 'EXPIRE' && op.key === slotHashKey);
    expect(expireOps).toHaveLength(0);
  });

  it('CHECKIN refreshes TTL so active slots are not expired between touches', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis, { slotTtlMs: 7_200_000 }); // 2h
    pool._setLoginFn(vi.fn().mockResolvedValue('.ASPXAUTH=abc'));

    const handle = await pool.checkout();
    // TTL from CREATE_SLOT
    const afterCreate = redis._ttls.get(`${pool.keyPrefix}:slot:${handle.slotId}`);
    expect(afterCreate).toBe(7200);

    await pool.checkin(handle);
    // TTL must still be 7200 (refreshed by CHECKIN)
    const afterCheckin = redis._ttls.get(`${pool.keyPrefix}:slot:${handle.slotId}`);
    expect(afterCheckin).toBe(7200);
  });
});

// ---------------------------------------------------------------------------
// Fix 3: reapOrphanSlots removes zombies, preserves valid slots
// ---------------------------------------------------------------------------

describe('Fix 3 — reapOrphanSlots', () => {
  it('removes a cookieless, not-in-set, stale orphan hash', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis, { staleCheckoutMs: 1000 });
    pool._setLoginFn(vi.fn().mockResolvedValue('.ASPXAUTH=cookie'));

    // Orphan: not in :slots set, no cookie, old timestamp
    const orphanKey = `${pool.keyPrefix}:slot:orphan-old`;
    redis._store.set(orphanKey, new Map([
      ['checkedOutBy', ''],
      ['checkedOutAt', '0'],
      ['lastUsedAt', String(Date.now() - 5000)], // 5s ago > staleCheckoutMs(1s)
    ]));

    const reaped = await pool.reapOrphanSlots();
    expect(reaped).toBe(1);
    expect(redis._store.has(orphanKey)).toBe(false);
  });

  it('preserves an active cookied slot that IS in the :slots set', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis, { staleCheckoutMs: 1000 });
    pool._setLoginFn(vi.fn().mockResolvedValue('.ASPXAUTH=live-cookie'));

    const handle = await pool.checkout();
    const slotHashKey = `${pool.keyPrefix}:slot:${handle.slotId}`;

    // Confirm it's in the :slots set
    const inSet = redis._sets.get(`${pool.keyPrefix}:slots`)?.has(handle.slotId);
    expect(inSet).toBe(true);

    const reaped = await pool.reapOrphanSlots();
    expect(reaped).toBe(0);

    // Slot still exists with its cookie
    expect(redis._store.has(slotHashKey)).toBe(true);
    expect(redis._store.get(slotHashKey)?.get('cookie')).toBe('.ASPXAUTH=live-cookie');
  });

  it('preserves a recent cookieless orphan (within staleCheckoutMs — mid-acquire race)', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis, { staleCheckoutMs: 120_000 }); // 2 min

    // Orphan with a very recent lastUsedAt
    const recentOrphanKey = `${pool.keyPrefix}:slot:orphan-recent`;
    redis._store.set(recentOrphanKey, new Map([
      ['checkedOutBy', 'test-service'],
      ['checkedOutAt', String(Date.now())],
      ['lastUsedAt', String(Date.now())], // right now — within stale window
    ]));

    const reaped = await pool.reapOrphanSlots();
    expect(reaped).toBe(0);
    expect(redis._store.has(recentOrphanKey)).toBe(true); // preserved
  });

  it('reaps multiple orphans in one call', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis, { staleCheckoutMs: 100 });
    pool._setLoginFn(vi.fn().mockResolvedValue('.ASPXAUTH=cookie'));

    const oldTs = String(Date.now() - 10_000);
    for (let i = 0; i < 5; i++) {
      const key = `${pool.keyPrefix}:slot:orphan-${i}`;
      redis._store.set(key, new Map([
        ['checkedOutBy', ''],
        ['lastUsedAt', oldTs],
      ]));
    }

    const reaped = await pool.reapOrphanSlots();
    expect(reaped).toBe(5);
    for (let i = 0; i < 5; i++) {
      expect(redis._store.has(`${pool.keyPrefix}:slot:orphan-${i}`)).toBe(false);
    }
  });

  it('reapOrphanSlots returns 0 in degraded mode (no Redis)', async () => {
    const pool = new SessionPool({
      account: 'api-bot',
      maxSize: 3,
      credentials: {
        baseUrl: 'https://test.acumatica.com',
        username: 'api-bot',
        password: 'secret',
        tenant: 'TestTenant',
      },
      redisUrl: '', // degraded mode
      serviceId: 'test-service',
    });

    const reaped = await pool.reapOrphanSlots();
    expect(reaped).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Fix 1 + 3 combined: after a 401 cycle, reaper finds no orphan
// ---------------------------------------------------------------------------

describe('Combined: 401 cycle + reaper cleans any stale remnants', () => {
  it('after a 401 withSession cycle, reaper finds nothing (fix 1 prevents creation)', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis, { staleCheckoutMs: 0 }); // staleMs=0 makes all records stale
    pool._setLoginFn(vi.fn().mockResolvedValue('.ASPXAUTH=cookie'));

    let call = 0;
    await pool.withSession(async () => {
      call++;
      if (call === 1) throw Object.assign(new Error('401'), { statusCode: 401 });
      return 'ok';
    });

    // Reaper should find zero orphans because fix 1 prevented zombie creation
    const reaped = await pool.reapOrphanSlots();
    expect(reaped).toBe(0);
  });
});
