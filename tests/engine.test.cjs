'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { KeeperEngine } = require('../lib/engine.js');
const { ApiError } = require('../lib/api.js');
const { SafetyError } = require('../lib/safety.js');

const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';
const C = '00000000-0000-4000-8000-000000000003';
const D = '00000000-0000-4000-8000-000000000004';
const E = '00000000-0000-4000-8000-000000000005';
const idFor = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const NOW = 1800000000000;
const DAY = 24 * 60 * 60 * 1000;
const row = (id, extra = {}) => ({ id, title: `Chat ${id.slice(-1)}`, gizmo_id: null, conversation_template_id: null, is_archived: false, pinned_time: null, is_starred: false, update_time: NOW - 400 * DAY, ...extra });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const budgetError = (retryAt = NOW + 60 * 60 * 1000) => Object.assign(new ApiError('Local request allowance is exhausted', 'REQUEST_BUDGET'), { requestSent: false, retryAt });

function fixture(options = {}) {
  const calls = [];
  let time = NOW;
  let sequence = 0;
  const api = {
    token: 'mock-session-token',
    capacityCalls: 0,
    capacityArguments: [],
    capacity: options.capacity || { allowed: true, reason: null, remaining: 120, retryAt: 0, nextWindowSlotAt: 0, projectRequests: 1 },
    normal: options.normal || [row(A), row(B)],
    archived: options.archived || [],
    projects: options.projects || { ids: new Set(), records: [] },
    details: new Map((options.normal || [row(A), row(B)]).map(record => [record.id, { ...record }])),
    async connect() { calls.push({ action: 'connect' }); },
    publicAccount() { return { id: 'account-personal', label: 'Personal workspace', email: 'test@example.invalid' }; },
    assertContext() { if (api.contextError) throw api.contextError; },
    async checkIdentity() { calls.push({ action: 'identity' }); if (api.onIdentity) await api.onIdentity(); api.assertContext(); },
    async listProjectConversations() { calls.push({ action: 'projects' }); return api.onProjects ? api.onProjects() : api.projects; },
    async listConversations({ archived }) { calls.push({ action: 'list', archived }); return archived ? api.archived : api.normal; },
    async getConversation(id, options) { calls.push({ action: 'get', id }); return api.onGet ? api.onGet(id, options) : api.details.get(id); },
    async requestCapacity(minimumRemaining) {
      api.capacityCalls++;
      api.capacityArguments.push(minimumRemaining);
      const capacity = api.onCapacity ? await api.onCapacity(minimumRemaining) : { ...api.capacity };
      const slotsAt = capacity.remaining >= (minimumRemaining ?? 0) ? 0 : capacity.nextWindowSlotAt;
      const blockedAt = ['paced', 'cooldown', 'budget'].includes(capacity.reason) ? capacity.retryAt : 0;
      return { capacityRetryAt: Math.max(slotsAt, blockedAt), ...capacity };
    },
    async deleteConversation(id, options) {
      if (api.onSubmitGate) await api.onSubmitGate(id, options);
      if (options?.signal?.aborted) throw Object.assign(new Error('Canceled'), { name: 'AbortError' });
      options?.beforeSubmit?.();
      calls.push({ action: 'patch', id });
      if (api.onDelete) return api.onDelete(id, options);
      return true;
    }
  };
  for (const record of api.archived) api.details.set(record.id, { ...record });
  const engine = new KeeperEngine({
    api,
    now: () => time,
    randomId: () => `scan-${++sequence}`,
    delay: options.delay || (async (_ms, signal) => {
      if (signal?.aborted) throw Object.assign(new Error('Canceled'), { name: 'AbortError' });
    }),
    withLock: options.withLock || (async callback => callback())
  });
  return {
    engine, api, calls,
    setTime: value => { time = value; },
    patches: () => calls.filter(call => call.action === 'patch'),
    record: id => engine.state.records.find(record => record.id === id),
    async scan(includeArchived = false, minAgeDays = 30, rules = {}) { engine.startScan({ includeArchived, minAgeDays, ...rules }); await engine.job; return engine.state; },
    async continueReview() { engine.startContinue({ scanId: engine.state.scanId }); await engine.job; return engine.state; },
    async refreshReview() { engine.startRefreshReview({ scanId: engine.state.scanId }); await engine.job; return engine.state; },
    async remove(ids = [A]) { engine.startDelete({ ids, scanId: engine.state.scanId, confirmation: `DELETE ${ids.length}` }); await engine.job; return engine.state; }
  };
}

describe('read-only scan and deletion eligibility', () => {
  test('scanning classifies ordinary, Project, GPT, and unknown chats without a PATCH', async () => {
    const f = fixture({
      normal: [row(A), row(B), row(C, { gizmo_id: 'g-custom-gpt' }), { id: D, title: 'Unknown' }],
      projects: { ids: new Set([B, E]), records: [row(B, { projectName: 'Project One' }), row(E, { projectName: 'Shared Project' })] }
    });
    const state = await f.scan();
    assert.equal(state.phase, 'ready');
    assert.equal(state.completedScan, true);
    assert.equal(f.record(A).classification, 'eligible');
    for (const id of [B, C, E]) assert.equal(f.record(id).classification, 'protected');
    assert.equal(f.record(D).classification, 'unverified');
    assert.equal(f.patches().length, 0);
    assert.deepEqual(f.calls.filter(call => call.action === 'get').map(call => call.id), [A]);
  });

  test('archived chats are excluded by default and only included on explicit opt-in', async () => {
    const f = fixture({ normal: [row(A)], archived: [row(B, { is_archived: true })] });
    await f.scan();
    assert.equal(f.record(B), undefined);
    assert.equal(f.calls.some(call => call.action === 'list' && call.archived), false);
    await f.scan(true);
    assert.equal(f.record(B).archived, true);
    assert.equal(f.record(B).classification, 'eligible');
    assert.equal(f.patches().length, 0);
  });

  test('an unavailable Project inventory prevents any deletion', async () => {
    const f = fixture();
    f.api.onProjects = async () => { throw new ApiError('Project scan blocked', 'AUTH'); };
    await f.scan();
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.engine.state.completedScan, false);
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: 'scan-1', confirmation: 'DELETE 1' }), error => error.code === 'STALE');
    assert.equal(f.patches().length, 0);
  });

  test('a partial detail scan cannot authorize already-classified chats', async () => {
    const f = fixture();
    f.api.onGet = async id => {
      if (id === B) throw new ApiError('Rate limited', 'RATE_LIMIT', 429);
      return f.api.details.get(id);
    };
    await f.scan();
    assert.equal(f.record(A).classification, 'eligible');
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.engine.state.completedScan, false);
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: f.engine.state.scanId, confirmation: 'DELETE 1' }), error => error.code === 'STALE');
    assert.equal(f.patches().length, 0);
  });

  test('one unavailable chat is unverified while other verifiable chats remain reviewable', async () => {
    const f = fixture();
    f.api.onGet = async id => {
      if (id === B) throw new ApiError('No longer available', 'NOT_FOUND', 404);
      return f.api.details.get(id);
    };
    await f.scan();
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.record(B).classification, 'unverified');
    assert.equal(f.record(A).classification, 'eligible');
  });

  test('normal and archived overlap keeps the conflicting chat without aborting unrelated review', async () => {
    const f = fixture({ archived: [row(A, { is_archived: true })] });
    await f.scan(true);
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.engine.state.completedScan, true);
    assert.equal(f.engine.state.records.filter(record => record.id === A).length, 1);
    assert.equal(f.record(A).classification, 'unverified');
    assert.equal(f.record(A).archived, true);
    assert.equal(f.record(B).classification, 'eligible');
    assert.match(f.engine.state.historyNotice, /overlapping|conflicting/i);
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: f.engine.state.scanId, confirmation: 'DELETE 1' }), error => error.code === 'SELECTION');
    assert.equal(f.patches().length, 0);
  });
});

describe('pinned and recent chats are excluded by the engine', () => {
  test('the default policy stays at 30 days and the controller advertises version 1.4.0', async () => {
    const f = fixture();
    const state = await f.scan();
    assert.equal(state.version, '1.4.0');
    assert.equal(state.minAgeDays, 30);
    assert.equal(state.cutoffAt, new Date(NOW - 30 * DAY).toISOString());
  });

  test('pinned chats are protected even when very old and outside Projects', async () => {
    const f = fixture({ normal: [row(A, { is_starred: true }), row(B, { pinned_time: '2020-01-01T00:00:00Z' })] });
    await f.scan();
    for (const id of [A, B]) {
      assert.equal(f.record(id).classification, 'protected');
      assert.throws(() => f.engine.startDelete({ ids: [id], scanId: f.engine.state.scanId, confirmation: 'DELETE 1' }), SafetyError);
    }
    assert.equal(f.patches().length, 0);
  });

  test('only activity strictly before the chosen cutoff is eligible', async () => {
    const f = fixture({ normal: [
      row(A, { update_time: NOW - 30 * DAY - 1 }),
      row(B, { update_time: NOW - 30 * DAY }),
      row(C, { update_time: NOW - 10 * DAY })
    ] });
    await f.scan();
    assert.equal(f.record(A).classification, 'eligible');
    assert.equal(f.record(B).classification, 'protected');
    assert.equal(f.record(C).classification, 'protected');
    await f.remove([A]);
    assert.deepEqual(f.patches().map(call => call.id), [A]);
  });

  test('every supported age preset enforces its exclusive cutoff to the millisecond', async () => {
    for (const minAgeDays of [1, 2, 3, 4, 15, 30, 60, 90, 180, 365]) {
      const f = fixture({ normal: [row(A, { update_time: NOW - minAgeDays * DAY - 1 }), row(B, { update_time: NOW - minAgeDays * DAY }), row(C, { update_time: NOW - minAgeDays * DAY + 1 })] });
      await f.scan(false, minAgeDays);
      assert.equal(f.engine.state.minAgeDays, minAgeDays);
      assert.equal(f.engine.state.cutoffAt, new Date(NOW - minAgeDays * DAY).toISOString());
      assert.equal(f.record(A).classification, 'eligible');
      assert.equal(f.record(B).classification, 'protected');
      assert.equal(f.record(C).classification, 'protected');
    }
  });

  test('invalid or unsupported age policies are rejected before scanning or fetching', () => {
    for (const minAgeDays of [0, -30, 5, 7, 14, 16, 29, 45, 30.5, 366, '1', '30', null, NaN, Infinity]) {
      const f = fixture();
      assert.throws(() => f.engine.startScan({ includeArchived: false, minAgeDays }), SafetyError);
      assert.equal(f.calls.length, 0);
      assert.equal(f.patches().length, 0);
    }
  });

  test('the age cutoff is frozen at scan start even when scanning takes time', async () => {
    const f = fixture({ normal: [row(A, { update_time: NOW - 30 * DAY + 1 })] });
    f.api.connect = async () => { f.setTime(NOW + 5 * 60 * 1000); };
    await f.scan();
    assert.equal(f.engine.state.cutoffAt, new Date(NOW - 30 * DAY).toISOString());
    assert.equal(f.record(A).classification, 'protected');
    assert.equal(f.patches().length, 0);
  });

  test('pinning a reviewed eligible chat before deletion causes a fresh-check skip', async () => {
    const f = fixture();
    await f.scan();
    f.api.details.set(A, row(A, { is_starred: true }));
    await f.remove([A, B]);
    assert.equal(f.record(A).classification, 'protected');
    assert.equal(f.record(A).result, 'skipped');
    assert.deepEqual(f.patches().map(call => call.id), [B]);
  });

  test('unknown pin status during the fresh check keeps the chat', async () => {
    const f = fixture();
    await f.scan();
    const detail = row(A);
    delete detail.pinned_time;
    f.api.details.set(A, detail);
    await f.remove([A]);
    assert.equal(f.record(A).classification, 'unverified');
    assert.equal(f.record(A).result, 'skipped');
    assert.equal(f.patches().length, 0);
  });

  test('recent activity after the scan cannot be bypassed through deletion request settings', async () => {
    const f = fixture();
    await f.scan();
    f.api.details.set(A, row(A, { create_time: NOW - 1000 * DAY, update_time: NOW - DAY }));
    f.engine.startDelete({ ids: [A], scanId: f.engine.state.scanId, confirmation: 'DELETE 1', minAgeDays: 0, cutoffAt: new Date(NOW + 100 * DAY).toISOString() });
    await f.engine.job;
    assert.equal(f.record(A).classification, 'protected');
    assert.equal(f.record(A).result, 'skipped');
    assert.equal(f.engine.state.minAgeDays, 30);
    assert.equal(f.engine.state.cutoffAt, new Date(NOW - 30 * DAY).toISOString());
    assert.equal(f.patches().length, 0);
  });

  test('a fresh timestamp at the original cutoff stays protected as the clock advances', async () => {
    const f = fixture();
    await f.scan();
    f.api.details.set(A, row(A, { update_time: NOW - 30 * DAY }));
    f.setTime(NOW + 10 * 60 * 1000);
    await f.remove([A]);
    assert.equal(f.record(A).classification, 'protected');
    assert.equal(f.patches().length, 0);
  });

  test('the one-day option preserves pins and Projects and uses the frozen cutoff during the fresh check', async () => {
    const f = fixture({ normal: [row(A, { update_time: NOW - 2 * DAY }), row(B, { is_starred: true }), row(C, { gizmo_id: 'g-p-project' })] });
    await f.scan(false, 1);
    assert.equal(f.record(A).classification, 'eligible');
    assert.equal(f.record(B).classification, 'protected');
    assert.equal(f.record(C).classification, 'protected');
    for (const id of [B, C]) assert.throws(() => f.engine.startDelete({ ids: [id], scanId: f.engine.state.scanId, confirmation: 'DELETE 1' }), error => error.code === 'SELECTION');
    f.api.details.set(A, row(A, { update_time: NOW - DAY }));
    f.setTime(NOW + 10 * 60 * 1000);
    await f.remove([A]);
    assert.equal(f.engine.state.minAgeDays, 1);
    assert.equal(f.engine.state.cutoffAt, new Date(NOW - DAY).toISOString());
    assert.equal(f.record(A).classification, 'protected');
    assert.equal(f.record(A).result, 'skipped');
    assert.equal(f.patches().length, 0);
  });
});

describe('all plausible candidates remain reachable in explicitly continued batches', () => {
  test('recent, pinned, and incomplete list metadata are classified without fetching details', async () => {
    const unknownPins = row(E);
    delete unknownPins.pinned_time;
    const unknownMembership = row(idFor(6));
    delete unknownMembership.gizmo_id;
    delete unknownMembership.conversation_template_id;
    const f = fixture({ normal: [
      row(A),
      row(B, { update_time: NOW - DAY }),
      row(C, { is_starred: true }),
      row(D, { update_time: null }),
      unknownPins,
      unknownMembership
    ] });
    // Even a detail response that could fill missing list metadata is not
    // needed: those rows cannot satisfy both sides of the safety classifier.
    for (const id of [D, E, idFor(6)]) f.api.details.set(id, row(id));
    await f.scan();
    assert.deepEqual(f.calls.filter(call => call.action === 'get').map(call => call.id), [A]);
    for (const id of [B, C]) assert.equal(f.record(id).classification, 'protected');
    for (const id of [D, E, idFor(6)]) assert.equal(f.record(id).classification, 'unverified');
    assert.equal(f.record(A).classification, 'eligible');
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.patches().length, 0);
  });

  test('157 candidates remain reachable through explicit continuations, with no repeated detail checks', async () => {
    const rows = Array.from({ length: 157 }, (_, index) => row(idFor(index + 1)));
    const f = fixture({ normal: rows });
    await f.scan();
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.engine.state.completedScan, true);
    assert.equal(f.engine.state.inventoryComplete, true);
    assert.equal(f.engine.state.pendingCount, 147);
    assert.equal(f.engine.state.reviewReason, 'batch-ready');
    assert.equal(f.engine.state.records.filter(record => record.classification === 'eligible').length, 10);
    assert.equal(f.engine.state.deletionBatchLimit, 10);
    let continuations = 0;
    while (f.engine.state.pendingCount) {
      const previous = f.engine.state.records.filter(record => record.classification === 'eligible').length;
      const oldScan = f.engine.state.scanId;
      await f.continueReview();
      assert.notEqual(f.engine.state.scanId, oldScan);
      assert.equal(f.engine.state.records.filter(record => record.classification === 'eligible').length, Math.min(157, previous + 10));
      assert.ok(++continuations <= 15);
    }
    assert.equal(f.engine.state.records.filter(record => record.classification === 'eligible').length, 157);
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.engine.state.reviewReason, 'complete');
    assert.deepEqual(f.calls.filter(call => call.action === 'get').map(call => call.id), rows.map(record => record.id));
    assert.equal(f.calls.filter(call => call.action === 'list').length, 1);
    assert.equal(f.calls.filter(call => call.action === 'projects').length, 1);
    assert.equal(f.patches().length, 0);
  });

  test('ten unverifiable details do not starve the later 147 candidates, and deletion still caps each batch at ten', async () => {
    const rows = Array.from({ length: 157 }, (_, index) => row(idFor(index + 1)));
    const f = fixture({ normal: rows });
    f.api.onGet = async id => {
      if (rows.slice(0, 5).some(record => record.id === id)) throw new ApiError('Unavailable', 'NOT_FOUND', 404);
      if (rows.slice(5, 10).some(record => record.id === id)) return { id, title: 'Incomplete detail metadata' };
      return f.api.details.get(id);
    };
    await f.scan();
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.engine.state.completedScan, true);
    assert.equal(f.engine.state.deletionBatchLimit, 10);
    assert.equal(f.engine.state.pendingCount, 137);
    assert.equal(f.engine.state.records.filter(record => record.classification === 'eligible').length, 10);
    assert.deepEqual(f.calls.filter(call => call.action === 'get').map(call => call.id), rows.slice(0, 20).map(record => record.id));
    let continuations = 0;
    while (f.engine.state.pendingCount) {
      await f.continueReview();
      assert.ok(++continuations <= 14);
    }
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.engine.state.records.length, 157);
    assert.equal(f.engine.raw.size, 157);
    assert.equal(f.calls.filter(call => call.action === 'projects').length, 1);
    assert.equal(f.calls.filter(call => call.action === 'list').length, 1);
    assert.deepEqual(f.calls.filter(call => call.action === 'get').map(call => call.id), rows.map(record => record.id));
    assert.equal(f.engine.state.records.filter(record => record.classification === 'eligible').length, 147);
    for (const record of rows.slice(0, 10)) assert.equal(f.record(record.id).classification, 'unverified');
    for (const record of rows.slice(10)) assert.equal(f.record(record.id).classification, 'eligible');
    const before = f.calls.length;
    assert.throws(() => f.engine.startDelete({ ids: rows.slice(0, 11).map(record => record.id), scanId: f.engine.state.scanId, confirmation: 'DELETE 11' }), error => error.code === 'SELECTION' && /limited to 10/.test(error.message));
    assert.equal(f.calls.length, before);
    assert.equal(f.patches().length, 0);
    const getsBefore = f.calls.filter(call => call.action === 'get').length;
    await f.refreshReview();
    assert.equal(f.calls.filter(call => call.action === 'get').length, getsBefore);
    assert.equal(f.engine.state.pendingCount, 0);
  });
});

describe('deletion capacity and identity-only review refresh', () => {
  test('the next detail cannot spend the deletion reserve, but checked chats remain deletable', async () => {
    const retryAt = NOW + 60 * 60 * 1000;
    const f = fixture();
    f.api.onCapacity = async () => ({ allowed: true, reason: null, remaining: f.api.capacityCalls === 1 ? 10 : 9, retryAt: 0, nextWindowSlotAt: retryAt, projectRequests: 1 });
    await f.scan();
    assert.equal(f.record(A).classification, 'eligible');
    assert.equal(f.record(B).classification, 'pending');
    assert.equal(f.engine.state.reviewReason, 'deletion-reserve');
    assert.equal(f.engine.state.scanRetryAt, retryAt);
    assert.equal(f.engine.state.errorCode, null);
    assert.equal(f.engine.state.retryAt, null);
    assert.equal(f.engine.state.reviewExpiresAt, NOW + 30 * 60 * 1000);
    assert.deepEqual(f.calls.filter(call => call.action === 'get').map(call => call.id), [A]);
    const scanId = f.engine.state.scanId;
    const before = f.calls.length;
    assert.throws(() => f.engine.startContinue({ scanId }), error => error.code === 'SCAN_RESERVE' && error.retryAt === retryAt);
    assert.equal(f.engine.state.scanId, scanId);
    assert.equal(f.engine.state.completedScan, true);
    assert.equal(f.calls.length, before);
    await f.remove([A]);
    assert.deepEqual(f.patches().map(call => call.id), [A]);
    assert.equal(f.record(B).classification, 'pending');
  });

  test('fresh Project request cost is included only when Project exclusion is enabled', async () => {
    for (const keepProjects of [true, false]) {
      const f = fixture({ normal: [row(A)], capacity: { allowed: true, reason: 'paced', remaining: 6, retryAt: NOW + 10000, nextWindowSlotAt: NOW + 60000, projectRequests: 2 } });
      await f.scan(false, 30, { keepProjects });
      assert.equal(f.record(A).classification, keepProjects ? 'pending' : 'eligible');
      assert.equal(f.calls.filter(call => call.action === 'get').length, keepProjects ? 0 : 1);
      assert.equal(f.engine.state.reviewReason, keepProjects ? 'deletion-reserve' : 'complete');
    }
  });

  test('the reserve deadline waits for enough slots rather than the first slot to expire', async () => {
    const firstSlot = NOW + 60000;
    const enoughSlots = NOW + 180000;
    const f = fixture();
    f.api.onCapacity = async minimum => ({ allowed: true, reason: null, remaining: f.api.capacityCalls === 1 ? 10 : 9, retryAt: 0, nextWindowSlotAt: firstSlot, capacityRetryAt: minimum ? enoughSlots : 0, projectRequests: 1 });
    await f.scan();
    assert.equal(f.engine.state.scanRetryAt, enoughSlots);
    assert.deepEqual(f.api.capacityArguments, [undefined, undefined, 11]);
    f.setTime(firstSlot);
    const before = f.calls.length;
    assert.throws(() => f.engine.startContinue({ scanId: f.engine.state.scanId }), error => error.code === 'SCAN_RESERVE' && error.retryAt === enoughSlots);
    assert.equal(f.calls.length, before);
    f.setTime(enoughSlots);
    f.api.onCapacity = null;
    f.api.capacity.remaining = 11;
    f.api.onIdentity = async () => { f.api.capacity.remaining--; };
    f.api.onGet = async id => { f.api.capacity.remaining--; return f.api.details.get(id); };
    await f.continueReview();
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.record(B).classification, 'eligible');
    assert.equal(f.api.capacity.remaining, 8);
    assert.equal(f.patches().length, 0);
  });

  test('a stale forecast after deletion checkpoints before spending another identity request', async () => {
    const firstForecast = NOW + 60000;
    const refreshedForecast = NOW + 180000;
    const f = fixture();
    f.api.onCapacity = async minimum => ({ allowed: true, reason: null, remaining: f.api.capacityCalls === 1 ? 10 : 9, retryAt: 0, nextWindowSlotAt: firstForecast, capacityRetryAt: minimum ? firstForecast : 0, projectRequests: 1 });
    await f.scan();
    await f.remove([A]);
    f.setTime(firstForecast);
    f.api.onCapacity = async minimum => ({ allowed: true, reason: null, remaining: 1, retryAt: 0, nextWindowSlotAt: firstForecast + 10000, capacityRetryAt: minimum ? refreshedForecast : 0, projectRequests: 1 });
    const before = f.calls.length;
    await f.continueReview();
    assert.deepEqual(f.calls.slice(before), []);
    assert.equal(f.engine.state.reviewReason, 'deletion-reserve');
    assert.equal(f.engine.state.scanRetryAt, refreshedForecast);
    assert.equal(f.api.capacityArguments.at(-1), 8);
    assert.equal(f.record(A).result, 'deleted');
    assert.equal(f.record(B).classification, 'pending');
    f.setTime(refreshedForecast);
    f.api.onCapacity = null;
    f.api.capacity.remaining = 8;
    f.api.onIdentity = async () => { f.api.capacity.remaining--; };
    f.api.onGet = async id => { f.api.capacity.remaining--; return f.api.details.get(id); };
    await f.continueReview();
    assert.equal(f.record(B).classification, 'eligible');
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.api.capacity.remaining, 5);
    assert.deepEqual(f.patches().map(call => call.id), [A]);
  });

  test('ready or elapsed forecasts checkpoint once without a past deadline or busy retry', async () => {
    for (const capacityRetryAt of [0, NOW - 1]) {
      const f = fixture({ normal: [row(A)] });
      f.api.onCapacity = async () => ({ allowed: true, reason: null, remaining: 6, retryAt: 0, nextWindowSlotAt: 0, capacityRetryAt, projectRequests: 1 });
      await f.scan();
      assert.equal(f.engine.state.phase, 'ready');
      assert.equal(f.engine.state.reviewReason, 'deletion-reserve');
      assert.equal(f.engine.state.scanRetryAt, null);
      assert.deepEqual(f.api.capacityArguments, [undefined, 8]);
      assert.equal(f.calls.some(call => call.action === 'get'), false);
    }
  });

  test('a global limit appearing in the forecast still reaches the normal request guard', async () => {
    for (const reason of ['budget', 'cooldown']) {
      const entered = deferred();
      const f = fixture({ normal: [row(A)] });
      const error = reason === 'budget' ? budgetError() : Object.assign(new ApiError('Saved server cooldown', 'RATE_LIMIT', 429), { requestSent: false, retryAt: NOW + 60000 });
      f.api.onCapacity = async minimum => ({ allowed: !minimum, reason: minimum ? reason : null, remaining: 6, retryAt: minimum ? error.retryAt : 0, nextWindowSlotAt: error.retryAt, capacityRetryAt: minimum ? error.retryAt : 0, projectRequests: 1 });
      f.api.onGet = async (_id, { signal }) => {
        const pause = f.api.onScanPause(error, signal);
        entered.resolve();
        await pause;
      };
      f.engine.startScan();
      if (reason === 'budget') {
        await f.engine.job;
        assert.equal(f.engine.state.phase, 'ready');
        assert.equal(f.engine.state.reviewReason, 'request-budget');
        assert.equal(f.engine.state.errorCode, 'REQUEST_BUDGET');
      } else {
        await entered.promise;
        assert.equal(f.engine.state.phase, 'paused');
        assert.equal(f.engine.state.pause.code, 'RATE_LIMIT');
        assert.notEqual(f.engine.state.reviewReason, 'deletion-reserve');
        f.engine.cancel();
        await f.engine.job;
      }
      assert.equal(f.patches().length, 0);
    }
  });

  test('missing or malformed shared capacity cannot silently bypass the reserve', async () => {
    for (const tamper of [
      f => { f.api.requestCapacity = undefined; },
      f => { f.api.capacity.remaining = -1; },
      f => { f.api.capacity.projectRequests = null; }
    ]) {
      const f = fixture();
      tamper(f);
      await f.scan();
      assert.equal(f.engine.state.phase, 'error');
      assert.equal(f.engine.state.errorCode, 'TRAFFIC_GUARD');
      assert.equal(f.engine.state.completedScan, false);
      assert.equal(f.calls.some(call => call.action === 'get'), false);
      assert.equal(f.patches().length, 0);
    }
  });

  test('a server cooldown takes precedence over the reserve and cannot publish an unrestricted batch', async () => {
    const entered = deferred();
    const f = fixture({ capacity: { allowed: false, reason: 'cooldown', remaining: 0, retryAt: NOW + 60000, nextWindowSlotAt: NOW + 60000, projectRequests: 1 } });
    const error = Object.assign(new ApiError('Saved server cooldown', 'RATE_LIMIT', 429), { retryAt: NOW + 60000, requestSent: false });
    f.api.onGet = async (_id, { signal }) => {
      const pause = f.api.onScanPause(error, signal);
      entered.resolve();
      await pause;
      throw new Error('Canceled scan must never reach this point');
    };
    f.engine.startScan();
    await entered.promise;
    assert.equal(f.engine.state.phase, 'paused');
    assert.equal(f.engine.state.pause.code, 'RATE_LIMIT');
    assert.equal(f.engine.state.reviewReason, null);
    assert.equal(f.engine.state.completedScan, false);
    f.engine.cancel();
    await f.engine.job;
    assert.equal(f.patches().length, 0);
  });

  test('refresh renews expired checked rows without requesting a pending detail or inventory', async () => {
    const rows = Array.from({ length: 12 }, (_, index) => row(idFor(index + 1)));
    const f = fixture({ normal: rows });
    await f.scan();
    const scanId = f.engine.state.scanId;
    const policy = f.engine.policy;
    const pendingIds = f.engine.state.records.filter(record => record.classification === 'pending').map(record => record.id);
    const cursor = f.engine.reviewCursor;
    f.setTime(NOW + 31 * 60 * 1000);
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId, confirmation: 'DELETE 1' }), error => error.code === 'STALE');
    const before = f.calls.length;
    const capacityBefore = f.api.capacityCalls;
    await f.refreshReview();
    assert.deepEqual(f.calls.slice(before).map(call => call.action), ['identity']);
    assert.equal(f.api.capacityCalls, capacityBefore);
    assert.deepEqual(f.engine.state.records.filter(record => record.classification === 'pending').map(record => record.id), pendingIds);
    assert.equal(f.engine.reviewCursor, cursor);
    assert.equal(f.engine.policy, policy);
    assert.notEqual(f.engine.state.scanId, scanId);
    assert.equal(f.engine.state.reviewReason, 'refreshed');
    assert.equal(f.engine.state.reviewExpiresAt, NOW + 61 * 60 * 1000);
    assert.equal(f.patches().length, 0);
    await f.remove([A]);
    const afterDeletion = f.calls.length;
    await f.refreshReview();
    assert.deepEqual(f.calls.slice(afterDeletion).map(call => call.action), ['identity']);
    assert.equal(f.record(A).result, 'deleted');
    assert.equal(f.engine.state.pendingCount, 2);
    assert.deepEqual(f.patches().map(call => call.id), [A]);
  });

  test('refresh can use deletion-reserved capacity without clearing the check-more deadline', async () => {
    const retryAt = NOW + 60 * 60 * 1000;
    const f = fixture();
    f.api.onCapacity = async () => ({ allowed: true, reason: null, remaining: f.api.capacityCalls === 1 ? 10 : 9, retryAt: 0, nextWindowSlotAt: retryAt, projectRequests: 1 });
    await f.scan();
    const before = f.calls.length;
    await f.refreshReview();
    assert.deepEqual(f.calls.slice(before).map(call => call.action), ['identity']);
    assert.equal(f.engine.state.pendingCount, 1);
    assert.equal(f.engine.state.scanRetryAt, retryAt);
    assert.throws(() => f.engine.startContinue({ scanId: f.engine.state.scanId }), error => error.code === 'SCAN_RESERVE');
    assert.equal(f.patches().length, 0);
  });
});

describe('local budget denial preserves a review without resuming deletion', () => {
  test('a real local-budget denial during scanning publishes checked rows and keeps the deadline', async () => {
    const f = fixture();
    const error = budgetError();
    f.api.onCapacity = async () => ({ allowed: false, reason: 'budget', remaining: 0, retryAt: error.retryAt, nextWindowSlotAt: error.retryAt, projectRequests: 1 });
    f.api.onGet = async (id, { signal }) => {
      if (id === B) return f.api.onScanPause(error, signal);
      return f.api.details.get(id);
    };
    await f.scan();
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.engine.state.reviewReason, 'request-budget');
    assert.equal(f.engine.state.error, null);
    assert.equal(f.engine.state.errorCode, 'REQUEST_BUDGET');
    assert.equal(f.engine.state.retryAt, error.retryAt);
    assert.equal(f.record(A).classification, 'eligible');
    assert.equal(f.record(B).classification, 'pending');
    assert.equal(f.engine.state.pendingCount, 1);
    assert.throws(() => f.engine.startRefreshReview({ scanId: f.engine.state.scanId }), failure => failure.code === 'REQUEST_BUDGET');
    assert.equal(f.patches().length, 0);
  });

  test('an unsent deletion-budget denial preserves prior results and requires fresh approval after waiting', async () => {
    const f = fixture();
    await f.scan();
    const originalScan = f.engine.state.scanId;
    const error = budgetError();
    f.api.onSubmitGate = async id => { if (id === B) throw error; };
    await f.remove([A, B]);
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.engine.state.reviewReason, 'request-budget');
    assert.notEqual(f.engine.state.scanId, originalScan);
    assert.equal(f.engine.state.completedScan, true);
    assert.equal(f.record(A).result, 'deleted');
    assert.equal(f.record(B).result, null);
    assert.deepEqual(f.patches().map(call => call.id), [A]);
    const before = f.calls.length;
    assert.throws(() => f.engine.startDelete({ ids: [B], scanId: f.engine.state.scanId, confirmation: 'DELETE 1' }), failure => failure.code === 'REQUEST_BUDGET');
    assert.throws(() => f.engine.startRefreshReview({ scanId: f.engine.state.scanId }), failure => failure.code === 'REQUEST_BUDGET');
    assert.equal(f.calls.length, before);
    f.setTime(error.retryAt);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.patches().map(call => call.id), [A]);
    assert.throws(() => f.engine.startDelete({ ids: [B], scanId: f.engine.state.scanId, confirmation: 'DELETE 1' }), failure => failure.code === 'STALE');
    f.api.onSubmitGate = null;
    const beforeRefresh = f.calls.length;
    await f.refreshReview();
    assert.deepEqual(f.calls.slice(beforeRefresh).map(call => call.action), ['identity']);
    assert.equal(f.record(A).result, 'deleted');
    assert.equal(f.record(B).result, null);
    assert.equal(f.engine.state.errorCode, null);
    assert.throws(() => f.engine.startDelete({ ids: [B], scanId: f.engine.state.scanId, confirmation: '' }), failure => failure.code === 'CONFIRMATION');
    await f.remove([B]);
    assert.deepEqual(f.patches().map(call => call.id), [A, B]);
  });

  test('a submitted mutation stays uncertain even if its error resembles an unsent budget denial', async () => {
    const f = fixture();
    await f.scan();
    f.api.onDelete = async () => { throw budgetError(); };
    await f.remove([A, B]);
    assert.equal(f.record(A).result, 'unknown');
    assert.equal(f.record(B).result, null);
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.engine.state.completedScan, false);
    assert.throws(() => f.engine.startRefreshReview({ scanId: f.engine.state.scanId }), error => error.code === 'STALE');
    assert.deepEqual(f.patches().map(call => call.id), [A]);
  });

  test('an actual server cooldown before submission remains a hard stop', async () => {
    const f = fixture();
    await f.scan();
    f.api.onSubmitGate = async () => { throw Object.assign(new ApiError('ChatGPT cooldown', 'RATE_LIMIT', 429), { retryAt: NOW + 60000, requestSent: false }); };
    await f.remove([A]);
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.record(A).result, 'failed');
    assert.equal(f.engine.state.errorCode, 'RATE_LIMIT');
    assert.throws(() => f.engine.startRefreshReview({ scanId: f.engine.state.scanId }), error => error.code === 'STALE');
    assert.equal(f.patches().length, 0);
  });
});

describe('checked-review checkpoints and cached continuation', () => {
  test('local classification finishes before detail requests, and an interrupted row stays pending', async () => {
    const entered = deferred();
    const outcome = deferred();
    const f = fixture({ normal: [row(A), row(B), row(C, { is_starred: true }), { id: D, title: 'Unknown' }] });
    f.api.onGet = async id => {
      if (id === B) { entered.resolve(); await outcome.promise; }
      return f.api.details.get(id);
    };
    f.engine.startScan();
    await entered.promise;
    assert.equal(f.engine.state.inventoryComplete, true);
    assert.equal(f.record(A).classification, 'eligible');
    assert.equal(f.record(B).classification, 'pending');
    assert.equal(f.record(C).classification, 'protected');
    assert.equal(f.record(D).classification, 'unverified');
    assert.equal(f.engine.state.pendingCount, 1);
    assert.equal(f.engine.finishReview().phase, 'stopping');
    outcome.resolve();
    await f.engine.job;
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.engine.state.completedScan, true);
    assert.equal(f.record(B).classification, 'pending');
    assert.equal(f.engine.state.pendingCount, 1);
    assert.throws(() => f.engine.startDelete({ ids: [B], scanId: f.engine.state.scanId, confirmation: 'DELETE 1' }), error => error.code === 'SELECTION');
    const originalScan = f.engine.state.scanId;
    const cutoff = f.engine.policy.cutoffAt;
    await f.continueReview();
    assert.equal(f.engine.state.phase, 'ready');
    assert.notEqual(f.engine.state.scanId, originalScan);
    assert.equal(f.engine.policy.cutoffAt, cutoff);
    assert.equal(f.record(B).classification, 'eligible');
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.calls.filter(call => call.action === 'connect').length, 1);
    assert.equal(f.calls.filter(call => call.action === 'projects').length, 1);
    assert.equal(f.calls.filter(call => call.action === 'list').length, 1);
    assert.deepEqual(f.calls.filter(call => call.action === 'get').map(call => call.id), [A, B, B]);
    assert.equal(f.patches().length, 0);
  });

  test('a paused checkpoint preserves its cooldown and cannot send requests early', async () => {
    const entered = deferred();
    let resumed = false;
    const f = fixture();
    const limited = Object.assign(new ApiError('Request budget reached', 'REQUEST_BUDGET'), { retryAt: NOW + 60000 });
    f.api.onGet = async (id, { signal }) => {
      if (id === B) {
        const pending = f.api.onScanPause(limited, signal);
        entered.resolve();
        await pending;
        resumed = true;
      }
      return f.api.details.get(id);
    };
    f.engine.startScan();
    await entered.promise;
    const before = f.calls.length;
    f.engine.finishReview();
    await f.engine.job;
    assert.equal(resumed, false);
    assert.equal(f.calls.length, before);
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.engine.state.pause, null);
    assert.equal(f.engine.state.errorCode, 'REQUEST_BUDGET');
    assert.equal(f.engine.state.retryAt, limited.retryAt);
    assert.equal(f.engine.state.pendingCount, 1);
    const scanId = f.engine.state.scanId;
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId, confirmation: 'DELETE 1' }), error => error.code === 'REQUEST_BUDGET' && error.retryAt === limited.retryAt);
    assert.throws(() => f.engine.startContinue({ scanId }), error => error.code === 'REQUEST_BUDGET');
    assert.equal(f.engine.state.completedScan, true);
    assert.equal(f.engine.state.scanId, scanId);
    assert.equal(f.calls.length, before);
    f.setTime(limited.retryAt);
    f.api.onGet = async id => f.api.details.get(id);
    await f.continueReview();
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.engine.state.errorCode, null);
    assert.equal(f.engine.state.retryAt, null);
    assert.notEqual(f.engine.state.scanId, scanId);
    assert.equal(f.calls.filter(call => call.action === 'list').length, 1);
    assert.equal(f.patches().length, 0);
  });

  test('checkpointing an incomplete inventory is rejected without authorizing anything', async () => {
    const entered = deferred();
    const outcome = deferred();
    const f = fixture();
    f.api.onProjects = async () => { entered.resolve(); await outcome.promise; return f.api.projects; };
    assert.throws(() => f.engine.finishReview(), error => error.code === 'CHECKPOINT');
    f.engine.startScan();
    await entered.promise;
    assert.equal(f.engine.state.inventoryComplete, false);
    assert.throws(() => f.engine.finishReview(), error => error.code === 'CHECKPOINT');
    f.engine.cancel();
    outcome.resolve();
    await f.engine.job;
    assert.equal(f.engine.state.completedScan, false);
    assert.equal(f.engine.state.scanId, null);
    assert.throws(() => f.engine.startContinue({ scanId: 'missing' }), error => error.code === 'STALE');
    assert.equal(f.patches().length, 0);
  });

  test('a healthy deletion can renew a finished review with one identity read and fresh approval', async () => {
    const f = fixture();
    await f.scan();
    const firstScan = f.engine.state.scanId;
    await f.remove([A]);
    assert.equal(f.engine.state.operationCompleted, true);
    assert.equal(f.engine.state.completedScan, false);
    const before = f.calls.length;
    await f.continueReview();
    assert.deepEqual(f.calls.slice(before).map(call => call.action), ['identity']);
    assert.notEqual(f.engine.state.scanId, firstScan);
    assert.equal(f.record(A).result, 'deleted');
    assert.equal(f.record(B).classification, 'eligible');
    assert.throws(() => f.engine.startDelete({ ids: [B], scanId: firstScan, confirmation: 'DELETE 1' }), error => error.code === 'STALE');
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: f.engine.state.scanId, confirmation: 'DELETE 1' }), error => error.code === 'SELECTION');
    assert.throws(() => f.engine.startDelete({ ids: [B], scanId: f.engine.state.scanId, confirmation: '' }), error => error.code === 'CONFIRMATION');
    assert.deepEqual(f.patches().map(call => call.id), [A]);
    await f.remove([B]);
    assert.deepEqual(f.patches().map(call => call.id), [A, B]);
  });

  test('an expired ready review can renew its approval without changing rules or reloading inventories', async () => {
    const f = fixture();
    await f.scan();
    const originalScan = f.engine.state.scanId;
    const originalPolicy = f.engine.policy;
    f.setTime(NOW + 31 * 60 * 1000);
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: originalScan, confirmation: 'DELETE 1' }), error => error.code === 'STALE');
    const before = f.calls.length;
    f.engine.startContinue({ scanId: originalScan, keepPinned: false, keepProjects: false, minAgeDays: 0 });
    assert.equal(f.engine.state.completedScan, false);
    await f.engine.job;
    assert.equal(f.engine.state.completedScan, true);
    assert.notEqual(f.engine.state.scanId, originalScan);
    assert.equal(f.engine.policy, originalPolicy);
    assert.equal(f.engine.policy.keepPinned, true);
    assert.equal(f.engine.policy.keepProjects, true);
    assert.equal(f.engine.policy.minAgeDays, 30);
    assert.deepEqual(f.calls.slice(before).map(call => call.action), ['identity']);
    assert.equal(f.patches().length, 0);
    await f.remove([A]);
    assert.deepEqual(f.patches().map(call => call.id), [A]);
  });

  test('continuing after a healthy partial-review deletion checks only remaining pending rows', async () => {
    const entered = deferred();
    const outcome = deferred();
    const f = fixture();
    f.api.onGet = async id => {
      if (id === B) { entered.resolve(); await outcome.promise; }
      return f.api.details.get(id);
    };
    f.engine.startScan();
    await entered.promise;
    f.engine.finishReview();
    outcome.resolve();
    await f.engine.job;
    await f.remove([A]);
    assert.equal(f.engine.state.operationCompleted, true);
    const before = f.calls.length;
    await f.continueReview();
    assert.deepEqual(f.calls.slice(before).filter(call => call.action === 'get').map(call => call.id), [B]);
    assert.equal(f.calls.slice(before).some(call => ['connect', 'list', 'projects'].includes(call.action)), false);
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.record(A).result, 'deleted');
    assert.equal(f.record(B).classification, 'eligible');
  });

  test('cached continuation requires the matching review, account, token, and complete inventory', async () => {
    for (const tamper of [
      f => { f.api.token = null; },
      f => { f.engine.state.inventoryComplete = false; },
      f => { f.api.publicAccount = () => ({ id: 'different-account' }); },
      f => { f.engine.policy = { ...f.engine.policy }; }
    ]) {
      const f = fixture();
      await f.scan();
      const before = f.calls.length;
      assert.throws(() => f.engine.startContinue({ scanId: 'wrong' }), error => error.code === 'STALE');
      tamper(f);
      assert.throws(() => f.engine.startContinue({ scanId: f.engine.state.scanId }), SafetyError);
      assert.equal(f.calls.length, before);
      assert.equal(f.patches().length, 0);
    }
  });

  test('failed and canceled deletion jobs cannot renew or continue the saved review', async () => {
    for (const mode of ['unknown', 'cancel']) {
      const f = fixture();
      await f.scan();
      if (mode === 'unknown') f.api.onDelete = async () => { throw new ApiError('Response lost', 'MUTATION_UNKNOWN'); };
      else f.api.onGet = async id => { f.engine.cancel(); return f.api.details.get(id); };
      await f.remove([A]);
      assert.equal(f.engine.state.operationCompleted, false);
      const before = f.calls.length;
      assert.throws(() => f.engine.startContinue({ scanId: f.engine.state.scanId }), error => error.code === 'STALE');
      assert.throws(() => f.engine.finishReview(), error => error.code === 'CHECKPOINT');
      assert.equal(f.calls.length, before);
      if (mode === 'unknown') assert.equal(f.record(A).result, 'unknown');
    }
  });
});

describe('checkbox rules are frozen for the reviewed inventory', () => {
  test('pin and Project/GPT exclusions default on and invalid flag types cannot start a scan', async () => {
    const f = fixture();
    await f.scan();
    assert.equal(f.engine.state.keepPinned, true);
    assert.equal(f.engine.state.keepProjects, true);
    assert.equal(Object.isFrozen(f.engine.policy), true);
    for (const key of ['keepPinned', 'keepProjects']) {
      for (const value of [null, 0, 1, 'false', {}, []]) {
        const invalid = fixture();
        assert.throws(() => invalid.engine.startScan({ [key]: value }), error => error.code === 'RULES');
        assert.equal(invalid.calls.length, 0);
      }
    }
  });

  test('each exclusion independently controls known and unknown pin or Project metadata', async () => {
    for (const keepPinned of [true, false]) {
      for (const keepProjects of [true, false]) {
        const unknownPin = row(E); delete unknownPin.pinned_time;
        const unknownProject = row(idFor(6)); delete unknownProject.gizmo_id; delete unknownProject.conversation_template_id;
        const f = fixture({ normal: [row(A), row(B, { is_starred: true }), row(C, { gizmo_id: 'g-p-project' }), row(D, { gizmo_id: 'g-custom-gpt' }), unknownPin, unknownProject, row(idFor(7), { is_starred: true, gizmo_id: 'g-p-project', update_time: NOW - DAY })], projects: { ids: new Set([C]), records: [row(C, { gizmo_id: 'g-p-project' })] } });
        await f.scan(false, 30, { keepPinned, keepProjects });
        assert.equal(f.record(A).classification, 'eligible');
        assert.equal(f.record(B).classification, keepPinned ? 'protected' : 'eligible');
        assert.equal(f.record(C).classification, keepProjects ? 'protected' : 'eligible');
        assert.equal(f.record(D).classification, keepProjects ? 'protected' : 'eligible');
        assert.equal(f.record(E).classification, keepPinned ? 'unverified' : 'eligible');
        assert.equal(f.record(idFor(6)).classification, keepProjects ? 'unverified' : 'eligible');
        assert.equal(f.record(idFor(7)).classification, 'protected');
        assert.equal(f.calls.filter(call => call.action === 'projects').length, 1);
        assert.equal(f.patches().length, 0);
      }
    }
  });

  test('disabled exclusions allow selected pinned and Project/GPT chats while retaining fresh date checks', async () => {
    const f = fixture({ normal: [row(A, { is_starred: true }), row(B, { gizmo_id: 'g-p-project' }), row(C, { gizmo_id: 'g-custom-gpt' })], projects: { ids: new Set([B]), records: [row(B, { gizmo_id: 'g-p-project' })] } });
    await f.scan(false, 30, { keepPinned: false, keepProjects: false });
    for (const id of [A, B, C]) assert.equal(f.record(id).classification, 'eligible');
    f.api.onProjects = async () => { throw new Error('Project exclusions are disabled; do not reload this inventory.'); };
    f.api.details.set(C, row(C, { gizmo_id: 'g-custom-gpt', update_time: NOW - DAY }));
    await f.remove([A, B, C]);
    assert.deepEqual(f.patches().map(call => call.id), [A, B]);
    assert.equal(f.record(C).classification, 'protected');
    assert.equal(f.record(C).result, 'skipped');
  });

  test('deletion messages cannot weaken the rules frozen during review', async () => {
    const f = fixture();
    await f.scan();
    f.api.details.set(A, row(A, { is_starred: true }));
    f.api.projects = { ids: new Set([B]), records: [row(B, { gizmo_id: 'g-p-new' })] };
    f.engine.startDelete({ ids: [A, B], scanId: f.engine.state.scanId, confirmation: 'DELETE 2', keepPinned: false, keepProjects: false });
    await f.engine.job;
    assert.equal(f.engine.policy.keepPinned, true);
    assert.equal(f.engine.policy.keepProjects, true);
    assert.equal(f.record(A).result, 'skipped');
    assert.equal(f.record(B).result, 'skipped');
    assert.equal(f.patches().length, 0);
  });
});

describe('read-only scan pauses require an explicit resume', () => {
  test('an elapsed cooldown does not retry automatically, and resume continues the same job and lock', async () => {
    const entered = deferred();
    let lockEntries = 0;
    let lockExits = 0;
    let lockHeld = false;
    let continued = 0;
    const f = fixture({ withLock: async callback => {
      lockEntries++;
      lockHeld = true;
      try { await callback(); }
      finally { lockHeld = false; lockExits++; }
    } });
    const error = Object.assign(new ApiError('Too many requests', 'RATE_LIMIT', 429), { retryAt: NOW + 60000 });
    f.api.onGet = async (id, { signal }) => {
      if (id === B) {
        const pending = f.api.onScanPause(error, signal);
        entered.resolve();
        await pending;
        continued++;
      }
      return f.api.details.get(id);
    };
    f.engine.startScan();
    const job = f.engine.job;
    await entered.promise;
    assert.equal(f.engine.state.phase, 'paused');
    assert.deepEqual(f.engine.state.pause, { code: 'RATE_LIMIT', until: error.retryAt, message: error.message });
    assert.equal(f.engine.state.completedScan, false);
    assert.equal(f.engine.state.scanId, null);
    assert.equal(f.record(A).classification, 'eligible');
    assert.equal(lockHeld, true);
    assert.match(f.engine.state.progress.message, /no automatic retry/i);
    assert.throws(() => f.engine.startScan(), error => error.code === 'BUSY');
    assert.throws(() => f.engine.startDelete({ ids: [A] }), error => error.code === 'BUSY');
    assert.throws(() => f.engine.resumeScan(), error => error.code === 'COOLDOWN');
    assert.equal(continued, 0);
    f.setTime(error.retryAt + 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.engine.state.phase, 'paused');
    assert.equal(continued, 0);
    assert.equal(lockExits, 0);
    assert.equal(f.engine.resumeScan().phase, 'scanning');
    assert.equal(f.engine.job, job);
    assert.equal(f.engine.state.pause, null);
    await job;
    assert.equal(continued, 1);
    assert.equal(lockEntries, 1);
    assert.equal(lockExits, 1);
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.engine.state.completedScan, true);
    assert.deepEqual(f.calls.map(call => call.action), ['connect', 'projects', 'list', 'get', 'get', 'identity']);
    assert.equal(f.patches().length, 0);
  });

  test('canceling a paused scan settles its pending read and discards deletion approval', async () => {
    const entered = deferred();
    let continued = false;
    const f = fixture();
    const error = Object.assign(new ApiError('Request budget reached', 'REQUEST_BUDGET'), { retryAt: NOW + 60000 });
    f.api.onGet = async (id, { signal }) => {
      const pending = f.api.onScanPause(error, signal);
      entered.resolve();
      await pending;
      continued = true;
      return f.api.details.get(id);
    };
    f.engine.startScan();
    await entered.promise;
    f.engine.cancel();
    await f.engine.job;
    assert.equal(continued, false);
    assert.equal(f.engine.state.phase, 'idle');
    assert.equal(f.engine.state.pause, null);
    assert.equal(f.engine.pendingScanPause, null);
    assert.equal(f.engine.state.completedScan, false);
    assert.deepEqual(f.calls.filter(call => call.action === 'get').map(call => call.id), [A]);
    assert.throws(() => f.engine.resumeScan(), error => error.code === 'PAUSE_STATE');
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: 'scan-1', confirmation: 'DELETE 1' }), error => error.code === 'STALE');
    assert.equal(f.patches().length, 0);
  });

  for (const code of ['RATE_LIMIT', 'REQUEST_BUDGET']) {
    test(`${code} without proof of an unsent budget denial stops the deletion batch`, async () => {
      const f = fixture();
      await f.scan();
      const error = Object.assign(new ApiError('Wait before sending more requests', code, code === 'RATE_LIMIT' ? 429 : 0), { retryAt: NOW + 60000 });
      let continued = false;
      f.api.onGet = async (id, { signal }) => {
        await f.api.onScanPause(error, signal);
        continued = true;
        return f.api.details.get(id);
      };
      await f.remove([A, B]);
      assert.equal(continued, false);
      assert.equal(f.engine.state.phase, 'error');
      assert.equal(f.engine.state.pause, null);
      assert.equal(f.engine.state.errorCode, code);
      assert.equal(f.engine.state.retryAt, error.retryAt);
      assert.equal(f.engine.state.completedScan, false);
      assert.match(f.engine.state.progress.message, /cannot be resumed.*no automatic retry.*wait/i);
      assert.equal(f.record(A).result, 'failed');
      assert.equal(f.record(B).result, null);
      assert.throws(() => f.engine.resumeScan(), error => error.code === 'PAUSE_STATE');
      assert.equal(f.patches().length, 0);
    });
  }

  test('a limit returned after a submitted mutation is uncertain and never resumable', async () => {
    const f = fixture();
    await f.scan();
    const error = Object.assign(new ApiError('Too many requests', 'RATE_LIMIT', 429), { retryAt: NOW + 60000 });
    f.api.onDelete = async (_id, { signal }) => f.api.onScanPause(error, signal);
    await f.remove([A, B]);
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.record(A).result, 'unknown');
    assert.equal(f.record(B).result, null);
    assert.throws(() => f.engine.resumeScan(), error => error.code === 'PAUSE_STATE');
    assert.deepEqual(f.patches().map(call => call.id), [A]);
  });
});

describe('review and approval are bound to exact selected IDs', () => {
  test('rejects stale scans, empty/duplicate/unknown/protected selections and mistyped confirmation', async () => {
    const f = fixture({ normal: [row(A), row(B, { gizmo_id: 'g-p-project' })] });
    await f.scan();
    const scanId = f.engine.state.scanId;
    for (const command of [
      { ids: [A], scanId: 'wrong', confirmation: 'DELETE 1' },
      { ids: [], scanId, confirmation: 'DELETE 0' },
      { ids: [A, A], scanId, confirmation: 'DELETE 2' },
      { ids: [C], scanId, confirmation: 'DELETE 1' },
      { ids: [B], scanId, confirmation: 'DELETE 1' },
      { ids: [A], scanId, confirmation: 'DELETE' },
      { ids: [A], scanId, confirmation: 'DELETE 2' }
    ]) assert.throws(() => f.engine.startDelete(command), SafetyError);
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.patches().length, 0);
  });

  test('expired or backward-clock approvals require another scan', async () => {
    const f = fixture();
    await f.scan();
    const command = { ids: [A], scanId: f.engine.state.scanId, confirmation: 'DELETE 1' };
    f.setTime(1800000000000 + 30 * 60 * 1000 + 1);
    assert.throws(() => f.engine.startDelete(command), error => error.code === 'STALE');
    f.setTime(1799999999999);
    assert.throws(() => f.engine.startDelete(command), error => error.code === 'STALE');
    assert.equal(f.patches().length, 0);
  });

  test('deletes only explicitly selected IDs after a fresh detail check', async () => {
    const f = fixture();
    await f.scan();
    const scanId = f.engine.state.scanId;
    const position = f.calls.length;
    await f.remove([A]);
    assert.deepEqual(f.patches().map(call => call.id), [A]);
    assert.equal(f.record(A).result, 'deleted');
    assert.equal(f.record(B).result, null);
    assert.equal(f.engine.state.phase, 'done');
    assert.equal(f.engine.state.completedScan, false);
    assert.deepEqual(f.calls.slice(position).map(call => call.action), ['identity', 'projects', 'identity', 'get', 'patch']);
    assert.throws(() => f.engine.startDelete({ ids: [B], scanId, confirmation: 'DELETE 1' }), error => error.code === 'STALE');
  });

  test('a workspace switch after scanning blocks the batch synchronously', async () => {
    const f = fixture();
    await f.scan();
    f.api.contextError = new ApiError('Workspace changed', 'ACCOUNT');
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: f.engine.state.scanId, confirmation: 'DELETE 1' }), error => error.code === 'ACCOUNT');
    assert.equal(f.patches().length, 0);
  });
});

describe('fresh checks preserve chats that changed after review', () => {
  test('a chat newly indexed inside a Project is skipped without PATCH', async () => {
    const f = fixture();
    await f.scan();
    f.api.projects = { ids: new Set([A]), records: [row(A, { projectId: 'g-p-project' })] };
    await f.remove([A]);
    assert.equal(f.record(A).classification, 'protected');
    assert.equal(f.record(A).result, 'skipped');
    assert.equal(f.patches().length, 0);
  });

  test('a Project move after the refreshed index is still caught by fresh chat details', async () => {
    const f = fixture();
    await f.scan();
    f.api.details.set(A, row(A, { gizmo_id: 'g-p-new-project' }));
    await f.remove([A, B]);
    assert.equal(f.record(A).classification, 'protected');
    assert.equal(f.record(A).result, 'skipped');
    assert.deepEqual(f.patches().map(call => call.id), [B]);
  });

  test('missing membership markers in fresh details cause a skip', async () => {
    const f = fixture();
    await f.scan();
    f.api.details.set(A, { id: A, title: 'Metadata shape changed' });
    await f.remove([A]);
    assert.equal(f.record(A).classification, 'unverified');
    assert.equal(f.record(A).result, 'skipped');
    assert.equal(f.patches().length, 0);
  });

  test('newly archived chats stay out of a normal-history-only batch', async () => {
    const f = fixture();
    await f.scan();
    f.api.details.set(A, row(A, { is_archived: true }));
    await f.remove([A]);
    assert.equal(f.record(A).result, 'skipped');
    assert.equal(f.patches().length, 0);
  });

  test('a failed refreshed Project index stops before any mutation', async () => {
    const f = fixture();
    await f.scan();
    f.api.onProjects = async () => { throw new SafetyError('Incomplete Project index', 'INCOMPLETE'); };
    await f.remove([A, B]);
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.patches().length, 0);
  });

  test('inconsistent fresh Project records and IDs cannot authorize deletion', async () => {
    const f = fixture();
    await f.scan();
    f.api.projects = { ids: new Set(), records: [row(A, { projectId: 'g-p-project' })] };
    await f.remove([A, B]);
    assert.equal(f.engine.state.phase, 'error');
    assert.match(f.engine.state.error, /membership records disagree/i);
    assert.equal(f.patches().length, 0);
  });

  test('a signed-in identity change immediately before a chat check stops the batch', async () => {
    const f = fixture();
    await f.scan();
    let checks = 0;
    f.api.onIdentity = async () => { if (++checks === 2) throw new ApiError('Signed-in user changed', 'ACCOUNT'); };
    await f.remove([A, B]);
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.patches().length, 0);
  });
});

describe('cancellation, locks and uncertain mutations', () => {
  test('canceling a scan leaves no usable deletion approval', async () => {
    const f = fixture();
    f.engine.startScan();
    f.engine.cancel();
    await f.engine.job;
    assert.equal(f.engine.state.phase, 'idle');
    assert.equal(f.engine.state.completedScan, false);
    assert.equal(f.patches().length, 0);
  });

  test('cancellation after the fresh detail GET prevents its PATCH', async () => {
    const f = fixture();
    await f.scan();
    f.api.onGet = async id => { f.engine.cancel(); return f.api.details.get(id); };
    await f.remove([A, B]);
    assert.equal(f.engine.state.phase, 'done');
    assert.equal(f.patches().length, 0);
  });

  test('stop during the submission gate aborts the wait before any PATCH is sent', async () => {
    const f = fixture();
    await f.scan();
    const entered = deferred();
    let activeSignal;
    f.api.onSubmitGate = async (_id, { signal }) => {
      activeSignal = signal;
      entered.resolve();
      await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('Canceled'), { name: 'AbortError' })), { once: true }));
    };
    f.engine.startDelete({ ids: [A, B], scanId: f.engine.state.scanId, confirmation: 'DELETE 2' });
    await entered.promise;
    assert.equal(f.engine.mutating, false);
    assert.equal(f.patches().length, 0);
    f.engine.cancel();
    assert.equal(activeSignal.aborted, true);
    await f.engine.job;
    assert.equal(f.engine.state.phase, 'done');
    assert.equal(f.engine.state.operationCompleted, false);
    assert.equal(f.record(A).result, null);
    assert.equal(f.record(B).result, null);
    assert.equal(f.patches().length, 0);
    assert.throws(() => f.engine.startContinue({ scanId: f.engine.state.scanId }), error => error.code === 'STALE');
  });

  test('the submission callback rechecks workspace after a pacing wait', async () => {
    const f = fixture();
    await f.scan();
    f.api.onSubmitGate = async () => { f.api.contextError = new ApiError('Workspace changed while waiting', 'ACCOUNT'); };
    await f.remove([A, B]);
    assert.equal(f.engine.mutating, false);
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.record(A).result, 'failed');
    assert.equal(f.record(B).result, null);
    assert.equal(f.patches().length, 0);
  });

  test('stop during a submitted deletion waits for its outcome and sends no next PATCH', async () => {
    const f = fixture();
    await f.scan();
    const submitted = deferred();
    const outcome = deferred();
    let activeSignal;
    f.api.onDelete = async (_id, { signal }) => { activeSignal = signal; submitted.resolve(); return outcome.promise; };
    f.engine.startDelete({ ids: [A, B], scanId: f.engine.state.scanId, confirmation: 'DELETE 2' });
    await submitted.promise;
    f.engine.cancel();
    assert.equal(f.engine.state.phase, 'stopping');
    assert.equal(activeSignal.aborted, false);
    outcome.resolve(true);
    await f.engine.job;
    assert.equal(f.record(A).result, 'deleted');
    assert.equal(f.record(B).result, null);
    assert.equal(f.engine.state.phase, 'done');
    assert.deepEqual(f.patches().map(call => call.id), [A]);
  });

  test('uncertain mutation outcomes stop the remaining batch and are never retried', async () => {
    const f = fixture();
    await f.scan();
    f.api.onDelete = async () => { throw new ApiError('Response lost', 'MUTATION_UNKNOWN'); };
    await f.remove([A, B]);
    assert.equal(f.record(A).result, 'unknown');
    assert.equal(f.record(B).result, null);
    assert.equal(f.engine.state.phase, 'error');
    assert.deepEqual(f.patches().map(call => call.id), [A]);
  });

  test('an account error after submitting a deletion is also an uncertain outcome', async () => {
    const f = fixture();
    await f.scan();
    f.api.onDelete = async () => { throw new ApiError('Workspace changed after response', 'ACCOUNT'); };
    await f.remove([A, B]);
    assert.equal(f.record(A).result, 'unknown');
    assert.equal(f.engine.state.phase, 'error');
    assert.deepEqual(f.patches().map(call => call.id), [A]);
  });

  test('rate limiting before PATCH stops with no mutation', async () => {
    const f = fixture();
    await f.scan();
    f.api.onGet = async () => { throw new ApiError('Rate limited', 'RATE_LIMIT', 429); };
    await f.remove([A, B]);
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.record(A).result, 'failed');
    assert.equal(f.patches().length, 0);
  });

  test('a lock conflict stops the operation instead of running concurrently', async () => {
    const f = fixture({ withLock: async () => { throw new SafetyError('Another tab is running', 'BUSY'); } });
    await f.scan();
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.calls.length, 0);
    assert.equal(f.patches().length, 0);
  });

  test('starting another operation while busy is rejected', async () => {
    const paused = deferred();
    const f = fixture({ withLock: async callback => { await paused.promise; await callback(); } });
    f.engine.startScan();
    assert.throws(() => f.engine.startScan(), error => error.code === 'BUSY');
    assert.throws(() => f.engine.startDelete({ ids: [A] }), error => error.code === 'BUSY');
    f.engine.cancel();
    paused.resolve();
    await f.engine.job;
    assert.equal(f.patches().length, 0);
  });
});
