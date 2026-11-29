'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { TrafficGate, TrafficLimitError, createChromeTrafficClient, POLICY } = require('../lib/traffic.js');

const NOW = 1800000000000;
function fixture() {
  let time = NOW;
  let stored;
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

describe('persistent shared request budget', () => {
  test('uses the fixed ten-second interval, 120-request hour and one-hour cooldown', () => {
    assert.equal(POLICY.minIntervalMs, 10000);
    assert.equal(POLICY.windowMs, 3600000);
    assert.equal(POLICY.maxRequests, 120);
    assert.equal(POLICY.cooldownMs, 3600000);
  });

  test('serial reservations cannot both spend the same interval', async () => {
    const f = fixture();
    const results = await Promise.all([f.gate.reserve(), f.gate.reserve()]);
    assert.equal(results.filter(result => result.allowed).length, 1);
    const blocked = results.find(result => !result.allowed);
    assert.equal(blocked.reason, 'paced');
    assert.equal(blocked.retryAt, NOW + POLICY.minIntervalMs);
    f.setTime(NOW + POLICY.minIntervalMs);
    assert.equal((await f.gate.reserve()).allowed, true);
  });

  test('status queries do not spend requests', async () => {
    const f = fixture();
    const first = await f.gate.reserve();
    assert.equal(first.remaining, POLICY.maxRequests - 1);
    for (let index = 0; index < 4; index++) assert.equal((await f.gate.status()).remaining, POLICY.maxRequests - 1);
    f.setTime(NOW + POLICY.minIntervalMs);
    assert.equal((await f.gate.reserve()).remaining, POLICY.maxRequests - 2);
  });

  test('the next rolling-window slot follows the earliest counted request without reserving or writing', async () => {
    const f = fixture();
    assert.equal((await f.gate.status()).nextWindowSlotAt, 0);
    await f.gate.reserve();
    f.setTime(NOW + POLICY.minIntervalMs);
    await f.gate.reserve();
    const writes = f.writes;
    const status = await f.gate.status();
    assert.equal(status.nextWindowSlotAt, NOW + POLICY.windowMs);
    assert.equal(status.used, 2);
    assert.equal(f.writes, writes);
    f.setTime(NOW + POLICY.windowMs);
    const restarted = await f.restart().status();
    assert.equal(restarted.used, 1);
    assert.equal(restarted.nextWindowSlotAt, NOW + POLICY.minIntervalMs + POLICY.windowMs);
    assert.equal(f.writes, writes);
    f.setTime(NOW + POLICY.minIntervalMs + POLICY.windowMs);
    assert.equal((await f.gate.status()).nextWindowSlotAt, 0);
  });

  test('capacity forecasts wait for enough rolling slots and remain read-only', async () => {
    const f = fixture();
    for (let index = 0; index < POLICY.maxRequests - 2; index++) {
      f.setTime(NOW + index * POLICY.minIntervalMs);
      await f.gate.reserve();
    }
    f.setTime(NOW + (POLICY.maxRequests - 2) * POLICY.minIntervalMs);
    const writes = f.writes;
    const before = f.stored;
    const forecast = await f.gate.status(5);
    const enoughAt = NOW + 2 * POLICY.minIntervalMs + POLICY.windowMs;
    assert.equal(forecast.remaining, 2);
    assert.equal(forecast.allowed, true, 'forecasting more capacity must not deny an otherwise permitted individual request');
    assert.equal(forecast.capacityRetryAt, enoughAt);
    assert.ok(forecast.capacityRetryAt > forecast.nextWindowSlotAt);
    assert.equal(f.writes, writes);
    assert.deepEqual(f.stored, before);
    f.setTime(enoughAt - 1);
    const justBefore = await f.restart().status(5);
    assert.equal(justBefore.remaining, 4);
    assert.equal(justBefore.capacityRetryAt, enoughAt);
    f.setTime(enoughAt);
    const ready = await f.restart().status(5);
    assert.equal(ready.remaining, 5);
    assert.equal(ready.capacityRetryAt, 0);
    assert.equal(f.writes, writes);
  });

  test('capacity forecasts preserve pacing and reject impossible or malformed minimums', async () => {
    const f = fixture();
    await f.gate.reserve();
    const writes = f.writes;
    assert.equal((await f.gate.status(5)).capacityRetryAt, NOW + POLICY.minIntervalMs);
    for (const minimum of [-1, 121, 1.5, '5', null, NaN]) {
      await assert.rejects(async () => f.gate.status(minimum), TrafficLimitError);
    }
    assert.equal(f.writes, writes);
  });

  test('an exhausted budget pauses until the full occupied request window clears', async () => {
    const f = fixture();
    for (let index = 0; index < POLICY.maxRequests; index++) {
      f.setTime(NOW + index * POLICY.minIntervalMs);
      assert.equal((await f.gate.reserve()).allowed, true);
    }
    const budgetEnd = NOW + (POLICY.maxRequests - 1) * POLICY.minIntervalMs + POLICY.windowMs;
    const writesBeforeStatus = f.writes;
    const status = await f.gate.status();
    assert.equal(status.reason, 'budget');
    assert.equal(status.retryAt, budgetEnd);
    assert.equal(status.nextWindowSlotAt, NOW + POLICY.windowMs);
    assert.ok(status.nextWindowSlotAt < status.retryAt, 'an early window slot must not shorten the full-budget pause');
    assert.equal((await f.gate.status(5)).capacityRetryAt, budgetEnd);
    assert.equal(f.writes, writesBeforeStatus);
    f.setTime(NOW + POLICY.maxRequests * POLICY.minIntervalMs);
    const blocked = await f.gate.reserve();
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'budget');
    assert.equal(blocked.remaining, 0);
    assert.equal(blocked.retryAt, budgetEnd);
    assert.equal(f.stored.budgetUntil, budgetEnd);
    f.setTime(budgetEnd - 1);
    assert.equal((await f.gate.reserve()).allowed, false);
    f.setTime(budgetEnd);
    const resumed = await f.gate.reserve();
    assert.equal(resumed.allowed, true);
    assert.equal(resumed.remaining, POLICY.maxRequests - 1);
  });

  test('recreating the gate cannot use an early expired slot to escape a saved budget pause', async () => {
    const f = fixture();
    for (let index = 0; index < POLICY.maxRequests; index++) {
      f.setTime(NOW + index * POLICY.minIntervalMs);
      await f.gate.reserve();
    }
    f.setTime(NOW + POLICY.maxRequests * POLICY.minIntervalMs);
    const blocked = await f.gate.reserve();
    f.setTime(NOW + POLICY.windowMs);
    const restarted = f.restart();
    const early = await restarted.reserve();
    assert.equal(early.remaining, 1);
    assert.equal(early.allowed, false);
    assert.equal(early.reason, 'budget');
    assert.equal(early.retryAt, blocked.retryAt);
    assert.equal(early.nextWindowSlotAt, NOW + POLICY.minIntervalMs + POLICY.windowMs);
    assert.equal((await restarted.status(1)).capacityRetryAt, blocked.retryAt);
    assert.equal(early.cooldownUntil, 0);
    await restarted.recordRateLimit(NOW + 3 * POLICY.windowMs);
    const serverBlock = await restarted.status();
    assert.equal(serverBlock.reason, 'cooldown');
    assert.equal(serverBlock.retryAt, NOW + 3 * POLICY.windowMs);
    assert.equal((await restarted.status(120)).capacityRetryAt, serverBlock.retryAt);
    assert.equal(f.stored.budgetUntil, blocked.retryAt);
  });

  test('recreating the gate cannot reset pacing or the recorded budget', async () => {
    const f = fixture();
    await f.gate.reserve();
    const restarted = f.restart();
    const blocked = await restarted.reserve();
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'paced');
    assert.equal((await restarted.status()).remaining, POLICY.maxRequests - 1);
  });

  test('rate limiting creates a persisted cooldown of at least one hour', async () => {
    const f = fixture();
    await f.gate.recordRateLimit(NOW + 30 * 1000);
    f.setTime(NOW + 30 * 60 * 1000);
    const status = await f.restart().status();
    assert.equal(status.allowed, false);
    assert.equal(status.reason, 'cooldown');
    assert.equal(status.retryAt, NOW + POLICY.cooldownMs);
  });

  test('longer server Retry-After values win and later calls cannot shorten a cooldown', async () => {
    const f = fixture();
    const longRetryAt = NOW + 2 * POLICY.cooldownMs;
    await f.gate.recordRateLimit(longRetryAt);
    await f.gate.recordRateLimit(NOW + 1000);
    assert.equal((await f.gate.status()).retryAt, longRetryAt);
    f.setTime(NOW + POLICY.cooldownMs);
    await f.gate.recordRateLimit(NOW);
    assert.equal((await f.restart().status()).retryAt, longRetryAt);
    f.setTime(longRetryAt);
    assert.equal((await f.gate.reserve()).allowed, true);
  });

  test('storage errors fail closed instead of granting unrecorded requests', async () => {
    const brokenRead = new TrafficGate({ read: async () => { throw new Error('Storage unavailable'); }, write: async () => {}, now: () => NOW });
    const brokenWrite = new TrafficGate({ read: async () => undefined, write: async () => { throw new Error('Storage full'); }, now: () => NOW });
    await assert.rejects(brokenRead.reserve());
    await assert.rejects(brokenWrite.reserve());
  });
});

describe('content-side traffic client does not bypass the persistent guard', () => {
  test('short pacing waits obtain a fresh reservation before allowing a request', async () => {
    const messages = [];
    const waits = [];
    let time = NOW;
    const client = createChromeTrafficClient({ runtime: { sendMessage: async message => {
      messages.push(message);
      return { ok: true, state: messages.length === 1 ? { allowed: false, reason: 'paced', retryAt: NOW + 10000 } : { allowed: true, reason: null, retryAt: 0 } };
    } } }, { now: () => time, delay: async ms => { waits.push(ms); time += ms; } });
    await client.beforeRequest();
    assert.deepEqual(waits, [10000]);
    assert.deepEqual(messages.map(message => message.action), ['RESERVE_REQUEST', 'RESERVE_REQUEST']);
  });

  test('cooldown and hourly-budget blocks never wait or retry automatically', async () => {
    for (const [reason, code] of [['cooldown', 'RATE_LIMIT'], ['budget', 'REQUEST_BUDGET']]) {
      let messages = 0;
      let waits = 0;
      const client = createChromeTrafficClient({ runtime: { sendMessage: async () => {
        messages++;
        return { ok: true, state: { allowed: false, reason, retryAt: NOW + 3600000 } };
      } } }, { now: () => NOW, delay: async () => { waits++; } });
      await assert.rejects(client.beforeRequest(), error => error instanceof TrafficLimitError && error.code === code && error.retryAt === NOW + 3600000);
      assert.equal(messages, 1);
      assert.equal(waits, 0);
    }
  });

  test('cancellation during a pacing wait prevents another reservation', async () => {
    const controller = new AbortController();
    let messages = 0;
    const client = createChromeTrafficClient({ runtime: { sendMessage: async () => {
      messages++;
      return { ok: true, state: { allowed: false, reason: 'paced', retryAt: NOW + 10000 } };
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

  test('missing or failed guard messaging cannot grant permission', async () => {
    assert.throws(() => createChromeTrafficClient({}), TrafficLimitError);
    for (const reply of [undefined, { ok: false }, { ok: true, state: { allowed: true } }, { ok: true, state: { allowed: 'yes', retryAt: 0 } }]) {
      const client = createChromeTrafficClient({ runtime: { sendMessage: async () => reply } });
      await assert.rejects(client.beforeRequest(), TrafficLimitError);
    }
    const disconnected = createChromeTrafficClient({ runtime: { sendMessage: async () => { throw new Error('Worker unavailable'); } } });
    await assert.rejects(disconnected.beforeRequest(), TrafficLimitError);
  });

  test('status and rate-limit recording use their dedicated messages without reserving a request', async () => {
    const messages = [];
    const client = createChromeTrafficClient({ runtime: { sendMessage: async message => {
      messages.push(message);
      return { ok: true, state: { allowed: false, reason: 'cooldown', retryAt: NOW + 3600000 } };
    } } });
    await client.status();
    await client.status(37);
    await client.recordRateLimit(NOW + 3600000);
    assert.deepEqual(messages, [
      { channel: 'project-keeper-traffic', action: 'GET_TRAFFIC_STATE', minimumRemaining: 0 },
      { channel: 'project-keeper-traffic', action: 'GET_TRAFFIC_STATE', minimumRemaining: 37 },
      { channel: 'project-keeper-traffic', action: 'RATE_LIMIT', retryAt: NOW + 3600000 }
    ]);
  });
});
