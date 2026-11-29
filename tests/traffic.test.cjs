'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { TrafficGate, TrafficLimitError, createChromeTrafficClient, POLICY, STORAGE_KEY } = require('../lib/traffic.js');

const NOW = 1800000000000;
function fixture(initialState) {
  let time = NOW;
  let stored = initialState === undefined ? undefined : structuredClone(initialState);
  let writes = 0;
  const dependencies = {
    read: async () => stored === undefined ? undefined : structuredClone(stored),
    write: async value => { stored = structuredClone(value); writes++; },
    now: () => time
  };
  return {
    gate: new TrafficGate(dependencies),
    restart: () => new TrafficGate(dependencies),
    setTime: value => { time = value; },
    get stored() { return structuredClone(stored); },
    get writes() { return writes; }
  };
}

function legacyState(extra = {}) {
  const requests = Array.from({ length: 120 }, (_, index) => NOW - (120 - index) * 1000);
  return { version: 1, requests, lastRequestAt: requests.at(-1), cooldownUntil: 0, budgetUntil: NOW + 3600000, ...extra };
}

describe('shared one-second pacing and actual server cooldowns', () => {
  test('uses one-second spacing and a one-minute fallback without an hourly request budget', () => {
    assert.deepEqual(POLICY, { minIntervalMs: 1000, fallbackCooldownMs: 60000 });
    assert.equal(STORAGE_KEY, 'projectKeeperTrafficV1', 'existing installations must be migrated instead of silently resetting saved waits');
  });

  test('simultaneous reservations cannot both use the same request interval', async () => {
    const f = fixture();
    const results = await Promise.all([f.gate.reserve(), f.gate.reserve()]);
    assert.equal(results.filter(result => result.allowed).length, 1);
    const blocked = results.find(result => !result.allowed);
    assert.equal(blocked.reason, 'paced');
    assert.equal(blocked.retryAt, NOW + 1000);
    f.setTime(NOW + 1000);
    assert.equal((await f.gate.reserve()).allowed, true);
  });

  test('hundreds of paced requests do not encounter the removed 120-request hourly stop', async () => {
    const f = fixture();
    for (let index = 0; index < 500; index++) {
      f.setTime(NOW + index * 1000);
      const result = await f.gate.reserve();
      assert.equal(result.allowed, true, `request ${index + 1} was unexpectedly stopped`);
      assert.equal(result.reason, null);
    }
    assert.deepEqual(f.stored, { version: 2, lastRequestAt: NOW + 499000, cooldownUntil: 0 });
    assert.equal(Object.hasOwn(await f.gate.status(), 'remaining'), false);
  });

  test('status inspection does not move the pacing timestamp or write an existing v2 state', async () => {
    const f = fixture();
    await f.gate.reserve();
    const before = f.stored;
    const writes = f.writes;
    for (let index = 0; index < 4; index++) {
      const status = await f.gate.status();
      assert.equal(status.reason, 'paced');
      assert.equal(status.retryAt, NOW + 1000);
    }
    assert.deepEqual(f.stored, before);
    assert.equal(f.writes, writes);
  });

  test('recreating the gate preserves the spacing after the last reservation', async () => {
    const f = fixture();
    await f.gate.reserve();
    const blocked = await f.restart().reserve();
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'paced');
    assert.equal(blocked.retryAt, NOW + 1000);
    f.setTime(NOW + 1000);
    assert.equal((await f.restart().reserve()).allowed, true);
  });

  test('a short server deadline is persisted exactly without being enlarged to an hour', async () => {
    const f = fixture();
    const retryAt = NOW + 15000;
    await f.gate.recordRateLimit(retryAt);
    assert.equal(f.stored.cooldownUntil, retryAt);
    f.setTime(retryAt - 1);
    const blocked = await f.restart().reserve();
    assert.equal(blocked.reason, 'cooldown');
    assert.equal(blocked.retryAt, retryAt);
    f.setTime(retryAt);
    assert.equal((await f.restart().reserve()).allowed, true);
  });

  test('a longer saved server deadline cannot be shortened by later rate-limit records', async () => {
    const f = fixture();
    const retryAt = NOW + 7200000;
    await f.gate.recordRateLimit(retryAt);
    await f.gate.recordRateLimit(NOW + 5000);
    await f.gate.recordRateLimit();
    assert.equal((await f.restart().status()).retryAt, retryAt);
    assert.equal(f.stored.cooldownUntil, retryAt);
  });

  test('an absent, invalid, or elapsed deadline uses only the sixty-second fallback', async () => {
    for (const deadline of [undefined, null, 0, NOW - 1, NOW, NaN, Infinity, 'invalid']) {
      const f = fixture();
      const result = await f.gate.recordRateLimit(deadline);
      assert.equal(result.reason, 'cooldown');
      assert.equal(result.retryAt, NOW + 60000);
      assert.equal(f.stored.cooldownUntil, NOW + 60000);
    }
  });

  test('v1 migration removes the old local request history and budget deadline', async () => {
    const f = fixture(legacyState());
    const status = await f.gate.status();
    assert.equal(status.allowed, true);
    assert.equal(status.reason, null);
    assert.equal(status.retryAt, 0);
    assert.deepEqual(f.stored, { version: 2, lastRequestAt: NOW - 1000, cooldownUntil: 0 });
    assert.equal((await f.restart().reserve()).allowed, true);
    assert.equal(f.stored.version, 2);
    assert.equal(Object.hasOwn(f.stored, 'requests'), false);
    assert.equal(Object.hasOwn(f.stored, 'budgetUntil'), false);
  });

  test('v1 migration retains an existing cooldown whose original source cannot be recovered', async () => {
    const retryAt = NOW + 7200000;
    const f = fixture(legacyState({ cooldownUntil: retryAt }));
    const status = await f.gate.status();
    assert.equal(status.allowed, false);
    assert.equal(status.reason, 'cooldown');
    assert.equal(status.retryAt, retryAt);
    assert.deepEqual(f.stored, { version: 2, lastRequestAt: NOW - 1000, cooldownUntil: retryAt });
    const denied = await f.restart().reserve();
    assert.equal(denied.allowed, false);
    assert.equal(denied.retryAt, retryAt);
    await f.gate.recordRateLimit(NOW + 5000);
    assert.equal(f.stored.cooldownUntil, retryAt);
  });

  test('invalid persisted timestamps cannot grant request permission', async () => {
    for (const state of [
      { version: 3, lastRequestAt: 0, cooldownUntil: 0 },
      { version: 2, lastRequestAt: '0', cooldownUntil: 0 },
      { version: 2, lastRequestAt: 0, cooldownUntil: NaN },
      legacyState({ cooldownUntil: -1 })
    ]) await assert.rejects(fixture(state).gate.reserve(), TrafficLimitError);
  });

  test('storage failures cannot grant an unrecorded request or silently discard a cooldown', async () => {
    const brokenRead = new TrafficGate({ read: async () => { throw new Error('Storage unavailable'); }, write: async () => {}, now: () => NOW });
    const brokenWrite = new TrafficGate({ read: async () => undefined, write: async () => { throw new Error('Storage full'); }, now: () => NOW });
    await assert.rejects(brokenRead.reserve());
    await assert.rejects(brokenWrite.reserve());
    await assert.rejects(brokenWrite.recordRateLimit(NOW + 15000));
  });
});

describe('content-side traffic client never bypasses the shared guard', () => {
  test('a one-second pacing wait obtains a new reservation before permitting a request', async () => {
    const messages = [];
    const waits = [];
    const client = createChromeTrafficClient({ runtime: { sendMessage: async message => {
      messages.push(message);
      return { ok: true, state: messages.length === 1 ? { allowed: false, reason: 'paced', retryAt: NOW + 1000 } : { allowed: true, reason: null, retryAt: 0 } };
    } } }, { now: () => NOW, delay: async ms => { waits.push(ms); } });
    await client.beforeRequest();
    assert.deepEqual(waits, [1000]);
    assert.deepEqual(messages.map(message => message.action), ['RESERVE_REQUEST', 'RESERVE_REQUEST']);
  });

  test('a saved server cooldown fails without waiting or retrying automatically', async () => {
    let messages = 0;
    let waits = 0;
    const client = createChromeTrafficClient({ runtime: { sendMessage: async () => {
      messages++;
      return { ok: true, state: { allowed: false, reason: 'cooldown', retryAt: NOW + 15000 } };
    } } }, { now: () => NOW, delay: async () => { waits++; } });
    await assert.rejects(client.beforeRequest(), error => error instanceof TrafficLimitError && error.code === 'RATE_LIMIT' && error.retryAt === NOW + 15000);
    assert.equal(messages, 1);
    assert.equal(waits, 0);
  });

  test('cancellation during pacing prevents another reservation', async () => {
    const controller = new AbortController();
    let messages = 0;
    const client = createChromeTrafficClient({ runtime: { sendMessage: async () => {
      messages++;
      return { ok: true, state: { allowed: false, reason: 'paced', retryAt: NOW + 1000 } };
    } } }, { now: () => NOW, delay: async (_ms, signal) => {
      assert.equal(signal, controller.signal);
      controller.abort();
      throw Object.assign(new Error('Canceled'), { name: 'AbortError' });
    } });
    await assert.rejects(client.beforeRequest({ signal: controller.signal }), error => error.name === 'AbortError');
    assert.equal(messages, 1);
  });

  test('cancellation before a request prevents even a reservation message', async () => {
    const controller = new AbortController();
    controller.abort();
    let messages = 0;
    const client = createChromeTrafficClient({ runtime: { sendMessage: async () => { messages++; } } });
    await assert.rejects(client.beforeRequest({ signal: controller.signal }), error => error.name === 'AbortError');
    assert.equal(messages, 0);
  });

  test('missing, malformed, failed, or obsolete guard responses never grant permission', async () => {
    assert.throws(() => createChromeTrafficClient({}), TrafficLimitError);
    for (const reply of [undefined, { ok: false }, { ok: true, state: { allowed: true } },
      { ok: true, state: { allowed: 'yes', retryAt: 0 } }, { ok: true, state: { allowed: false, reason: 'budget', retryAt: NOW + 3600000 } }]) {
      const client = createChromeTrafficClient({ runtime: { sendMessage: async () => reply } });
      await assert.rejects(client.beforeRequest(), TrafficLimitError);
    }
    const disconnected = createChromeTrafficClient({ runtime: { sendMessage: async () => { throw new Error('Worker unavailable'); } } });
    await assert.rejects(disconnected.beforeRequest(), TrafficLimitError);
  });

  test('status and rate-limit recording use their dedicated messages without requesting a reservation', async () => {
    const messages = [];
    const client = createChromeTrafficClient({ runtime: { sendMessage: async message => {
      messages.push(message);
      return { ok: true, state: { allowed: false, reason: 'cooldown', retryAt: NOW + 15000 } };
    } } });
    await client.status();
    await client.recordRateLimit(NOW + 15000);
    assert.deepEqual(messages, [
      { channel: 'project-keeper-traffic', action: 'GET_TRAFFIC_STATE' },
      { channel: 'project-keeper-traffic', action: 'RATE_LIMIT', retryAt: NOW + 15000 }
    ]);
  });
});
