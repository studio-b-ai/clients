/**
 * In-memory Redis substitute for SessionPool unit tests. Tracks calls and
 * implements the hash/set ops plus a JS mirror of each pool Lua script.
 * session-pool.integration.test.ts runs the real scripts against Redis; keep
 * this mirror in step with them.
 *
 * Lua discriminators (unique structural tokens per script):
 *   CHECKOUT_LUA     — contains 'SMEMBERS' and 'checkedOutBy'
 *   CHECKIN_LUA      — contains 'lastUsedAt', not 'SADD' or 'SMEMBERS'
 *   RENEW_LEASE_LUA  — contains 'leaseToken', not 'lastUsedAt' or 'SMEMBERS'
 *   CREATE_SLOT_LUA  — contains 'SADD' and the 'cookie' hash field name
 *   EVICT_SLOT_LUA   — contains 'SREM' and 'DEL'
 */

import { vi } from 'vitest';

export function makeFakeRedis() {
  const store = new Map<string, Map<string, string>>();
  const ttls = new Map<string, number>(); // key → TTL in seconds
  const sets = new Map<string, Set<string>>();

  const ops: Array<{ op: string; key: string; args?: unknown }> = [];

  const touchTtl = (key: string, ttlSeconds: number) => {
    if (ttlSeconds > 0) {
      ttls.set(key, ttlSeconds);
      ops.push({ op: 'EXPIRE', key, args: ttlSeconds });
    }
  };

  const fake = {
    // --- hash ops ---
    hset: vi.fn(async (key: string, ...fieldValues: string[]) => {
      if (!store.has(key)) store.set(key, new Map());
      const h = store.get(key)!;
      for (let i = 0; i < fieldValues.length; i += 2) {
        h.set(fieldValues[i], fieldValues[i + 1]);
      }
      ops.push({ op: 'HSET', key });
      return 1;
    }),
    hget: vi.fn(async (key: string, field: string) => store.get(key)?.get(field) ?? null),
    hgetall: vi.fn(async (key: string) => {
      const h = store.get(key);
      if (!h) return {};
      return Object.fromEntries(h.entries());
    }),
    del: vi.fn(async (...keys: string[]) => {
      ops.push({ op: 'DEL', key: keys.join(',') });
      let count = 0;
      for (const k of keys) {
        if (store.delete(k)) count++;
        sets.delete(k);
        ttls.delete(k);
      }
      return count;
    }),
    expire: vi.fn(async (key: string, seconds: number) => {
      ttls.set(key, seconds);
      ops.push({ op: 'EXPIRE', key, args: seconds });
      return 1;
    }),

    // --- set ops ---
    sadd: vi.fn(async (key: string, ...members: string[]) => {
      if (!sets.has(key)) sets.set(key, new Set());
      const s = sets.get(key)!;
      let added = 0;
      for (const m of members) { if (!s.has(m)) { s.add(m); added++; } }
      return added;
    }),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      const s = sets.get(key);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) { if (s.delete(m)) removed++; }
      return removed;
    }),
    scard: vi.fn(async (key: string) => sets.get(key)?.size ?? 0),
    smembers: vi.fn(async (key: string) => [...(sets.get(key) ?? [])]),

    // --- string ops ---
    get: vi.fn(async (_key: string) => null),

    // --- SCAN ---
    scan: vi.fn(async (_cursor: string, _matchOp: string, pattern: string, _countOp: string, _count: number): Promise<[string, string[]]> => {
      const prefix = pattern.replace(/\*$/, '');
      const allKeys: string[] = [];
      for (const k of store.keys()) {
        if (k.startsWith(prefix)) allKeys.push(k);
      }
      return ['0', allKeys];
    }),

    // --- pipeline ---
    pipeline: vi.fn(() => ({
      del: vi.fn(function(this: any, key: string) {
        ops.push({ op: 'pipeline.DEL', key });
        store.delete(key);
        return this;
      }),
      exec: vi.fn(async () => []),
    })),

    eval: vi.fn(async (script: string, _numKeys: number, ...args: string[]) => {
      if (script.includes('SMEMBERS') && script.includes('checkedOutBy')) {
        const [slotsSetKey, keyPrefix, serviceId, nowArg, staleArg, ttlArg, leaseToken] = args;
        const now = parseInt(nowArg, 10);
        const staleMs = parseInt(staleArg, 10);
        const ttlSeconds = parseInt(ttlArg ?? '0', 10);

        for (const sid of [...(sets.get(slotsSetKey) ?? [])]) {
          const sk = `${keyPrefix}:slot:${sid}`;
          const h = store.get(sk);
          const checkedOutBy = h?.get('checkedOutBy') ?? '';
          const available = checkedOutBy === '';
          const checkedOutAt = parseInt(h?.get('checkedOutAt') ?? '0', 10);
          const stale = !available && checkedOutAt > 0 && (now - checkedOutAt) > staleMs;
          if (!available && !stale) continue;
          h?.set('checkedOutBy', serviceId);
          h?.set('checkedOutAt', String(now));
          h?.set('leaseToken', leaseToken ?? '');
          touchTtl(sk, ttlSeconds);
          return [sid, h?.get('cookie') ?? '', stale ? '1' : '0'];
        }
        return [null];
      }

      if (script.includes('lastUsedAt') && !script.includes('SADD') && !script.includes('SMEMBERS')) {
        const [slotHashKey, now, ttlArg, leaseToken] = args;
        const h = store.get(slotHashKey);
        if (!h || !leaseToken || h.get('leaseToken') !== leaseToken) {
          ops.push({ op: 'CHECKIN_REJECTED', key: slotHashKey });
          return 0;
        }
        h.set('checkedOutBy', '');
        h.set('checkedOutAt', '0');
        h.set('leaseToken', '');
        h.set('lastUsedAt', now);
        touchTtl(slotHashKey, parseInt(ttlArg ?? '0', 10));
        ops.push({ op: 'CHECKIN', key: slotHashKey });
        return 1;
      }

      if (script.includes('leaseToken') && !script.includes('lastUsedAt') && !script.includes('SMEMBERS')) {
        const [slotHashKey, leaseToken, now, ttlArg] = args;
        const h = store.get(slotHashKey);
        if (!h || !leaseToken || h.get('leaseToken') !== leaseToken) {
          ops.push({ op: 'RENEW_REJECTED', key: slotHashKey });
          return 0;
        }
        h.set('checkedOutAt', now);
        touchTtl(slotHashKey, parseInt(ttlArg ?? '0', 10));
        ops.push({ op: 'RENEW', key: slotHashKey });
        return 1;
      }

      if (script.includes('SADD') && script.includes("'cookie'")) {
        const [slotsSetKey, slotHashKey, slotId, cookie, serviceId, now, ttlArg, leaseToken] = args;
        if (!sets.has(slotsSetKey)) sets.set(slotsSetKey, new Set());
        sets.get(slotsSetKey)!.add(slotId);
        store.set(slotHashKey, new Map([
          ['cookie', cookie],
          ['createdAt', now],
          ['lastUsedAt', now],
          ['checkedOutBy', serviceId],
          ['checkedOutAt', now],
          ['leaseToken', leaseToken ?? ''],
        ]));
        ops.push({ op: 'CREATE_SLOT', key: slotHashKey });
        touchTtl(slotHashKey, parseInt(ttlArg ?? '0', 10));
        return 1;
      }

      if (script.includes('SREM') && script.includes('DEL')) {
        const [slotsSetKey, slotHashKey, slotId] = args;
        sets.get(slotsSetKey)?.delete(slotId);
        store.delete(slotHashKey);
        ops.push({ op: 'EVICT', key: slotHashKey });
        return 1;
      }

      return null;
    }),

    on: vi.fn(),
    quit: vi.fn(async () => 'OK'),

    // Expose internals for assertions
    _store: store,
    _sets: sets,
    _ttls: ttls,
    _ops: ops,
  };

  return fake;
}

export type FakeRedis = ReturnType<typeof makeFakeRedis>;
