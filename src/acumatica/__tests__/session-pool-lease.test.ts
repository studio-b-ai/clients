/**
 * Checkout lease tokens and the withSession heartbeat.
 *
 * A slow call used to be reclaimed after staleCheckoutMs and handed to a
 * second caller with the same cookie; the first caller's late checkin then
 * freed the slot while the second was still using it. Each checkout now
 * carries a unique leaseToken: checkin/renewLease only act while it matches,
 * and withSession heartbeats so a live call is never reclaimed.
 */

import { describe, it, expect, vi } from 'vitest';
import { SessionPool, SessionPoolExhaustedError, type PoolEvent } from '../session-pool.js';
import { makeFakeRedis, type FakeRedis } from './fake-pool-redis.js';

function makePool(
  fakeRedis: FakeRedis | null,
  overrides: Partial<ConstructorParameters<typeof SessionPool>[0]> = {},
) {
  const pool = new SessionPool({
    account: 'api-bot',
    maxSize: 1,
    credentials: {
      baseUrl: 'https://test.acumatica.com',
      username: 'api-bot',
      password: 'secret',
      tenant: 'TestTenant',
    },
    redisUrl: fakeRedis ? 'redis://localhost:6379' : '',
    serviceId: 'test-service',
    staleCheckoutMs: 1_000,
    checkoutTimeoutMs: 200,
    pollIntervalMs: 20,
    ...overrides,
  });
  if (fakeRedis) (pool as unknown as Record<string, unknown>)['redis'] = fakeRedis;
  pool._setLoginFn(vi.fn().mockResolvedValue('.ASPXAUTH=cookie'));
  return pool;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function backdate(redis: FakeRedis, pool: SessionPool, slotId: string, ms: number) {
  redis._store.get(`${pool.keyPrefix}:slot:${slotId}`)!.set('checkedOutAt', String(Date.now() - ms));
}

describe('lease ownership (Redis)', () => {
  it('a reclaimed caller\'s late checkin leaves the new holder\'s checkout intact', async () => {
    const redis = makeFakeRedis();
    const events: PoolEvent[] = [];
    const pool = makePool(redis, { onEvent: (e) => events.push(e) });

    const caller1 = await pool.checkout();
    backdate(redis, pool, caller1.slotId, 5_000);

    const caller2 = await pool.checkout();
    expect(caller2.slotId).toBe(caller1.slotId);
    expect(caller2.leaseToken).not.toBe(caller1.leaseToken);
    expect(events.map((e) => e.type)).toContain('stale_reclaimed');

    await pool.checkin(caller1);

    const slot = redis._store.get(`${pool.keyPrefix}:slot:${caller2.slotId}`)!;
    expect(slot.get('checkedOutBy')).toBe('test-service');
    expect(slot.get('leaseToken')).toBe(caller2.leaseToken);
    expect(redis._ops.some((op) => op.op === 'CHECKIN_REJECTED')).toBe(true);
    await expect(pool.checkout()).rejects.toThrow(SessionPoolExhaustedError);

    await pool.checkin(caller2);
    expect(slot.get('checkedOutBy')).toBe('');
    const caller3 = await pool.checkout();
    expect(caller3.slotId).toBe(caller2.slotId);
  });

  it('a normal checkin frees the slot and clears the lease token', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis);

    const handle = await pool.checkout();
    expect(handle.leaseToken).toMatch(/^[0-9a-f-]{36}$/);
    await pool.checkin(handle);

    const slot = redis._store.get(`${pool.keyPrefix}:slot:${handle.slotId}`)!;
    expect(slot.get('checkedOutBy')).toBe('');
    expect(slot.get('leaseToken')).toBe('');
    expect((await pool.status()).available).toBe(1);
  });

  it('each checkout of the same slot gets a fresh token; an old handle cannot check in twice', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis);

    const first = await pool.checkout();
    await pool.checkin(first);
    const second = await pool.checkout();
    expect(second.slotId).toBe(first.slotId);
    expect(second.leaseToken).not.toBe(first.leaseToken);

    await pool.checkin(first);
    expect((await pool.status()).checkedOut).toBe(1);
    await pool.checkin(second);
    expect((await pool.status()).checkedOut).toBe(0);
  });

  it('checkin on an evicted slot does not recreate the hash (no zombie)', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis);

    const handle = await pool.checkout();
    const key = `${pool.keyPrefix}:slot:${handle.slotId}`;
    redis._store.delete(key);
    redis._sets.get(`${pool.keyPrefix}:slots`)!.delete(handle.slotId);

    await pool.checkin(handle);
    expect(redis._store.has(key)).toBe(false);
    expect(await pool.reapOrphanSlots()).toBe(0);
  });

  it('renewLease returns false once the slot is reclaimed, and does not touch it', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis);

    const caller1 = await pool.checkout();
    expect(await pool.renewLease(caller1)).toBe(true);
    backdate(redis, pool, caller1.slotId, 5_000);
    const caller2 = await pool.checkout();
    const slot = redis._store.get(`${pool.keyPrefix}:slot:${caller2.slotId}`)!;
    const reclaimedAt = slot.get('checkedOutAt');

    await sleep(5);
    expect(await pool.renewLease(caller1)).toBe(false);
    expect(slot.get('checkedOutAt')).toBe(reclaimedAt);
    expect(await pool.renewLease(caller2)).toBe(true);
    expect(Number(slot.get('checkedOutAt'))).toBeGreaterThan(Number(reclaimedAt));
  });
});

describe('withSession heartbeat', () => {
  it('a call running past staleCheckoutMs is not reclaimed by a second caller', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis, { staleCheckoutMs: 150, leaseHeartbeatMs: 30, checkoutTimeoutMs: 400 });

    let secondCaller: Promise<unknown> | undefined;
    const result = await pool.withSession(async () => {
      secondCaller = pool.checkout().then(
        () => 'reclaimed',
        (err) => err,
      );
      await sleep(600);
      return 'slow-write-done';
    });

    expect(result).toBe('slow-write-done');
    expect(await secondCaller).toBeInstanceOf(SessionPoolExhaustedError);
    expect(redis._ops.filter((op) => op.op === 'RENEW').length).toBeGreaterThan(5);
    expect(redis._ops.some((op) => op.op === 'RENEW_REJECTED')).toBe(false);
    expect((await pool.status()).available).toBe(1);
  });

  it('stops heartbeating once withSession returns or throws', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis, { staleCheckoutMs: 90, leaseHeartbeatMs: 20 });

    await pool.withSession(async () => sleep(70));
    await expect(
      pool.withSession(async () => {
        await sleep(70);
        throw new Error('upstream 500');
      }),
    ).rejects.toThrow('upstream 500');

    const renewsAtEnd = redis._ops.filter((op) => op.op.startsWith('RENEW')).length;
    expect(renewsAtEnd).toBeGreaterThan(0);
    await sleep(100);
    expect(redis._ops.filter((op) => op.op.startsWith('RENEW')).length).toBe(renewsAtEnd);
  });

  it('heartbeats the retry handle after a 401 eviction', async () => {
    const redis = makeFakeRedis();
    const pool = makePool(redis, { staleCheckoutMs: 90, leaseHeartbeatMs: 20 });

    let call = 0;
    let retrySlotKey = '';
    await pool.withSession(async (handle) => {
      if (++call === 1) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
      retrySlotKey = `${pool.keyPrefix}:slot:${handle.slotId}`;
      await sleep(80);
    });

    expect(redis._ops.some((op) => op.op === 'RENEW' && op.key === retrySlotKey)).toBe(true);
    expect(redis._store.get(retrySlotKey)!.get('checkedOutBy')).toBe('');
  });

  it('defaults leaseHeartbeatMs to min(staleCheckoutMs / 3, 30 s); 0 disables it', async () => {
    expect(makePool(null, { staleCheckoutMs: 60_000 }).leaseHeartbeatMs).toBe(20_000);
    expect(makePool(null, { staleCheckoutMs: 120_000 }).leaseHeartbeatMs).toBe(30_000);
    expect(makePool(null, { staleCheckoutMs: 330_000 }).leaseHeartbeatMs).toBe(30_000);
    expect(makePool(null, { staleCheckoutMs: 300_000, leaseHeartbeatMs: 0 }).leaseHeartbeatMs).toBe(0);

    const redis = makeFakeRedis();
    const pool = makePool(redis, { staleCheckoutMs: 60, leaseHeartbeatMs: 0 });
    await pool.withSession(async () => sleep(80));
    expect(redis._ops.some((op) => op.op.startsWith('RENEW'))).toBe(false);
  });
});

describe('lease ownership (degraded, no Redis)', () => {
  it('a reclaimed caller\'s late checkin leaves the new holder\'s checkout intact', async () => {
    const pool = makePool(null);
    const localSlots = (pool as unknown as { localSlots: Map<string, { checkedOutAt: number }> }).localSlots;

    const caller1 = await pool.checkout();
    expect(caller1.degraded).toBe(true);
    localSlots.get(caller1.slotId)!.checkedOutAt = Date.now() - 5_000;

    const caller2 = await pool.checkout();
    expect(caller2.slotId).toBe(caller1.slotId);

    await pool.checkin(caller1);
    expect((await pool.status()).checkedOut).toBe(1);
    expect(await pool.renewLease(caller1)).toBe(false);
    expect(await pool.renewLease(caller2)).toBe(true);

    await pool.checkin(caller2);
    expect((await pool.status()).checkedOut).toBe(0);
  });

  it('withSession heartbeat keeps a slow degraded call from being reclaimed', async () => {
    const pool = makePool(null, { staleCheckoutMs: 150, leaseHeartbeatMs: 30, checkoutTimeoutMs: 300 });

    let secondCaller: Promise<unknown> | undefined;
    await pool.withSession(async () => {
      secondCaller = pool.checkout().then(
        () => 'reclaimed',
        (err) => err,
      );
      await sleep(500);
    });

    expect(await secondCaller).toBeInstanceOf(SessionPoolExhaustedError);
  });
});
