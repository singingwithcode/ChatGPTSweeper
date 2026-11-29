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
const rateError = (retryAt = NOW + 60000) => Object.assign(new ApiError('ChatGPT cooldown', 'RATE_LIMIT', 429), { requestSent: false, retryAt });

function fixture(options = {}) {
  const calls = [];
  let time = NOW;
  let sequence = 0;
  const api = {
    token: 'mock-session-token',
    capacityCalls: 0,
    normal: options.normal || [row(A), row(B)],
    archived: options.archived || [],
    projects: options.projects || { ids: new Set(), records: [] },
    details: new Map((options.normal || [row(A), row(B)]).map(record => [record.id, { ...record }])),
    async connect(options) { calls.push({ action: 'connect' }); if (api.onConnect) await api.onConnect(options); },
    publicAccount() { return { id: 'account-personal', label: 'Personal workspace', email: 'test@example.invalid' }; },
    assertContext() { if (api.contextError) throw api.contextError; },
    async checkIdentity(options) { calls.push({ action: 'identity' }); if (api.onIdentity) await api.onIdentity(options); api.assertContext(); },
    async listProjectConversations(options) { calls.push({ action: 'projects' }); return api.onProjects ? api.onProjects(options) : api.projects; },
    async listConversations(options) { calls.push({ action: 'list', archived: options.archived }); return api.onList ? api.onList(options) : options.archived ? api.archived : api.normal; },
    async getConversation(id, options) { calls.push({ action: 'get', id }); return api.onGet ? api.onGet(id, options) : api.details.get(id); },
    async requestCapacity() { api.capacityCalls++; throw new Error('Inventory reviews must not request scan capacity.'); },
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
    withLock: options.withLock || (async callback => callback())
  });
  return {
    engine, api, calls,
    setTime: value => { time = value; },
    patches: () => calls.filter(call => call.action === 'patch'),
    record: id => engine.state.records.find(record => record.id === id),
    async scan(includeArchived = false, minAgeDays = 30, rules = {}) { engine.startScan({ includeArchived, minAgeDays, ...rules }); await engine.job; return engine.state; },
    async refreshReview() { engine.startRefreshReview({ scanId: engine.state.scanId }); await engine.job; return engine.state; },
    async remove(ids = [A]) { engine.startDelete({ ids, scanId: engine.state.scanId }); await engine.job; return engine.state; }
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
    assert.deepEqual(f.calls.filter(call => call.action === 'get'), []);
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
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: 'scan-1' }), error => error.code === 'STALE');
    assert.equal(f.patches().length, 0);
  });

  test('a failed final identity check cannot authorize already-classified inventory rows', async () => {
    const f = fixture();
    f.api.onIdentity = async () => { throw new ApiError('Signed-in user changed', 'ACCOUNT'); };
    await f.scan();
    assert.equal(f.record(A).classification, 'eligible');
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.engine.state.completedScan, false);
    assert.equal(f.engine.state.scanComplete, false);
    assert.equal(f.engine.state.inventoryComplete, false);
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: f.engine.state.scanId }), error => error.code === 'STALE');
    assert.equal(f.patches().length, 0);
  });

  test('an unavailable selected chat is skipped while another selected chat can be deleted', async () => {
    const f = fixture();
    f.api.onGet = async id => {
      if (id === B) throw new ApiError('No longer available', 'NOT_FOUND', 404);
      return f.api.details.get(id);
    };
    await f.scan();
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.record(B).classification, 'eligible');
    await f.remove([A, B]);
    assert.equal(f.record(B).classification, 'unverified');
    assert.equal(f.record(B).result, 'skipped');
    assert.equal(f.record(A).classification, 'eligible');
    assert.deepEqual(f.patches().map(call => call.id), [A]);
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
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: f.engine.state.scanId }), error => error.code === 'SELECTION');
    assert.equal(f.patches().length, 0);
  });
});

describe('one complete inventory review covers every returned chat', () => {
  test('167 matching chats are all eligible in one scan with no detail or capacity requests', async () => {
    const rows = Array.from({ length: 167 }, (_, index) => row(idFor(index + 1)));
    const f = fixture({ normal: rows });
    f.api.onGet = async () => { throw new Error('A scan must not fetch conversation details.'); };
    await f.scan();
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.engine.state.inventoryComplete, true);
    assert.equal(f.engine.state.scanComplete, true);
    assert.equal(f.engine.state.completedScan, true);
    assert.equal(f.engine.state.reviewReason, 'complete');
    assert.equal(f.engine.state.records.length, 167);
    assert.equal(f.engine.state.records.filter(record => record.classification === 'eligible').length, 167);
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.engine.state.records.some(record => record.classification === 'pending'), false);
    assert.equal(f.api.capacityCalls, 0);
    assert.deepEqual(f.calls.map(call => call.action), ['connect', 'projects', 'list', 'identity']);
    assert.equal(f.patches().length, 0);
    for (const record of f.engine.state.records) assert.match(record.reason, /loaded chat list.*before deletion/i);
    assert.equal(typeof f.engine.startContinue, 'undefined');
    assert.equal(typeof f.engine.finishReview, 'undefined');
    assert.equal(Object.hasOwn(f.engine.state, 'scanRetryAt'), false);
    assert.equal(Object.hasOwn(f.engine.state, 'deletionBatchLimit'), false);
    f.api.onGet = null;
    const selected = [idFor(2), idFor(80), idFor(167)];
    await f.remove(selected);
    assert.deepEqual(f.calls.filter(call => call.action === 'get').map(call => call.id), selected);
    assert.deepEqual(f.patches().map(call => call.id), selected);
    assert.equal(f.api.capacityCalls, 0);
  });

  test('the full inventory separates actual exclusions from missing safety metadata without a detail GET', async () => {
    const unknownPin = row(idFor(6)); delete unknownPin.pinned_time;
    const unknownProject = row(idFor(7)); delete unknownProject.gizmo_id; delete unknownProject.conversation_template_id;
    const f = fixture({ normal: [row(A), row(B, { is_starred: true }), row(C), row(D, { gizmo_id: 'g-custom-gpt' }), row(E, { update_time: NOW - DAY }), unknownPin, unknownProject, row(idFor(8), { update_time: null }), row(idFor(9), { is_visible: false })], projects: { ids: new Set([C]), records: [row(C, { gizmo_id: 'g-p-project' })] } });
    await f.scan();
    assert.equal(f.engine.state.scanComplete, true);
    assert.equal(f.engine.state.records.length, 9);
    assert.equal(f.record(A).classification, 'eligible');
    for (const id of [B, C, D, E, idFor(9)]) assert.equal(f.record(id).classification, 'protected');
    for (const id of [idFor(6), idFor(7), idFor(8)]) assert.equal(f.record(id).classification, 'unverified');
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.calls.some(call => call.action === 'get'), false);
    assert.equal(f.api.capacityCalls, 0);
    assert.equal(f.patches().length, 0);
  });

  test('a usable review requires full-scan completion and no unclassified or pending row', async () => {
    const f = fixture();
    assert.throws(() => f.engine.completeReview('complete'), error => error.code === 'STALE');
    await f.scan();
    const scanId = f.engine.state.scanId;
    f.record(A).classification = 'pending';
    assert.throws(() => f.engine.completeReview('complete'), error => error.code === 'INCOMPLETE');
    assert.equal(f.engine.state.scanId, scanId);
    f.record(A).classification = 'eligible';
    f.engine.state.scanComplete = false;
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId }), error => error.code === 'STALE');
    assert.equal(f.patches().length, 0);
  });
});

describe('all selected eligible chats run in one sequential deletion operation', () => {
  test('all 167 matching chats are deleted exactly once without a typed phrase or count cap', async () => {
    const rows = Array.from({ length: 167 }, (_, index) => row(idFor(index + 1)));
    const f = fixture({ normal: rows });
    await f.scan();
    const selected = rows.map(record => record.id).reverse();
    const before = f.calls.length;
    let activeMutations = 0;
    let peakMutations = 0;
    let confirmed = 0;
    f.api.onIdentity = async () => { assert.equal(activeMutations, 0); };
    f.api.onGet = async id => {
      assert.equal(activeMutations, 0);
      return f.api.details.get(id);
    };
    f.api.onDelete = async () => {
      activeMutations++;
      peakMutations = Math.max(peakMutations, activeMutations);
      assert.equal(f.engine.mutating, true);
      await new Promise(resolve => setImmediate(resolve));
      confirmed++;
      activeMutations--;
      return true;
    };
    f.engine.startDelete({ ids: selected, scanId: f.engine.state.scanId });
    assert.equal(f.engine.state.progress.total, 167);
    await f.engine.job;
    assert.equal(f.engine.state.phase, 'done');
    assert.equal(f.engine.state.operationCompleted, true);
    assert.equal(f.engine.state.completedScan, false);
    assert.equal(confirmed, 167);
    assert.equal(peakMutations, 1);
    assert.deepEqual(f.patches().map(call => call.id), selected);
    assert.deepEqual(f.calls.filter(call => call.action === 'get').map(call => call.id), selected);
    assert.equal(f.calls.slice(before).filter(call => call.action === 'identity').length, 168);
    assert.equal(f.calls.slice(before).filter(call => call.action === 'projects').length, 1);
    assert.equal(f.engine.state.records.every(record => record.result === 'deleted'), true);
    assert.equal(f.engine.state.progress.current, 167);
    assert.equal(f.engine.state.progress.total, 167);
    assert.match(f.engine.state.progress.message, /all 167 selected chats: 167 deleted, 0 kept/i);
  });

  test('an invalid final selection rejects the whole large operation before any account request', async () => {
    const rows = Array.from({ length: 167 }, (_, index) => row(idFor(index + 1)));
    const f = fixture({ normal: [...rows, row(idFor(168), { is_starred: true })] });
    await f.scan();
    const selected = rows.map(record => record.id);
    const before = f.calls.length;
    for (const invalidLast of [idFor(168), idFor(169), selected[0]]) {
      assert.throws(() => f.engine.startDelete({ ids: [...selected, invalidLast], scanId: f.engine.state.scanId }), error => error.code === 'SELECTION');
    }
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.engine.state.completedScan, true);
    assert.equal(f.calls.length, before);
    assert.equal(f.patches().length, 0);
  });

  test('pin and Project changes later in a large selection are kept while other selected chats finish', async () => {
    const rows = Array.from({ length: 167 }, (_, index) => row(idFor(index + 1)));
    const f = fixture({ normal: rows });
    await f.scan();
    f.api.onDelete = async id => {
      if (id === idFor(1)) {
        f.api.details.set(idFor(80), row(idFor(80), { is_starred: true }));
        f.api.details.set(idFor(120), row(idFor(120), { gizmo_id: 'g-p-new-project' }));
      }
      return true;
    };
    await f.remove(rows.map(record => record.id));
    const kept = new Set([idFor(80), idFor(120)]);
    assert.deepEqual(f.patches().map(call => call.id), rows.filter(record => !kept.has(record.id)).map(record => record.id));
    for (const id of kept) {
      assert.equal(f.record(id).classification, 'protected');
      assert.equal(f.record(id).result, 'skipped');
    }
    assert.equal(f.engine.state.operationCompleted, true);
    assert.equal(f.engine.state.progress.current, 167);
    assert.equal(f.engine.state.records.filter(record => record.result === 'deleted').length, 165);
  });

  test('a signed-in user switch after ten deletions stops the remaining selected chats', async () => {
    const rows = Array.from({ length: 27 }, (_, index) => row(idFor(index + 1)));
    const f = fixture({ normal: rows });
    await f.scan();
    let identities = 0;
    f.api.onIdentity = async () => {
      if (++identities === 12) throw new ApiError('Signed-in user changed', 'ACCOUNT');
    };
    await f.remove(rows.map(record => record.id));
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.engine.state.errorCode, 'ACCOUNT');
    assert.equal(f.engine.state.operationCompleted, false);
    assert.deepEqual(f.patches().map(call => call.id), rows.slice(0, 10).map(record => record.id));
    assert.equal(f.record(idFor(11)).result, 'failed');
    assert.equal(f.record(idFor(27)).result, null);
    assert.throws(() => f.engine.startRefreshReview({ scanId: f.engine.state.scanId }), error => error.code === 'STALE');
  });
});

describe('inventory and final-identity waits never publish partial scans', () => {
  test('incomplete inventories cannot set either completion flag', async () => {
    for (const fail of [
      f => { f.api.projects = { ids: new Set(), records: [row(A)] }; },
      f => { f.api.onList = async () => null; }
    ]) {
      const f = fixture();
      fail(f);
      await f.scan();
      assert.equal(f.engine.state.phase, 'error');
      assert.equal(f.engine.state.inventoryComplete, false);
      assert.equal(f.engine.state.scanComplete, false);
      assert.equal(f.engine.state.completedScan, false);
      assert.equal(f.engine.state.scanId, null);
      assert.equal(f.calls.some(call => call.action === 'get'), false);
      assert.equal(f.patches().length, 0);
    }
  });

  test('a server cooldown at the final identity check waits for explicit resume before completing the scan', async () => {
    const entered = deferred();
    const f = fixture();
    const error = rateError();
    let resumed = false;
    f.api.onIdentity = async ({ signal }) => {
      const pause = f.api.onScanPause(error, signal);
      entered.resolve();
      await pause;
      resumed = true;
    };
    f.engine.startScan();
    await entered.promise;
    assert.equal(f.engine.state.phase, 'paused');
    assert.equal(f.engine.state.records.length, 2);
    assert.equal(f.record(A).classification, 'eligible');
    assert.equal(f.engine.state.inventoryComplete, false);
    assert.equal(f.engine.state.scanComplete, false);
    assert.equal(f.engine.state.completedScan, false);
    assert.equal(f.engine.state.scanId, null);
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: 'none' }), failure => failure.code === 'BUSY');
    assert.throws(() => f.engine.resumeScan(), failure => failure.code === 'COOLDOWN');
    f.setTime(error.retryAt);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resumed, false);
    assert.equal(f.engine.state.phase, 'paused');
    f.engine.resumeScan();
    await f.engine.job;
    assert.equal(resumed, true);
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.engine.state.inventoryComplete, true);
    assert.equal(f.engine.state.scanComplete, true);
    assert.equal(f.engine.state.completedScan, true);
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.calls.some(call => call.action === 'get'), false);
    assert.equal(f.api.capacityCalls, 0);
    assert.equal(f.patches().length, 0);
  });

  test('a history pause resumes the same inventory operation without publishing or replaying it', async () => {
    const entered = deferred();
    const f = fixture();
    const error = rateError();
    f.api.onList = async ({ signal }) => {
      const pause = f.api.onScanPause(error, signal);
      entered.resolve();
      await pause;
      return f.api.normal;
    };
    f.engine.startScan();
    const job = f.engine.job;
    await entered.promise;
    assert.equal(f.engine.state.records.length, 0);
    assert.equal(f.engine.state.scanComplete, false);
    assert.equal(f.engine.state.completedScan, false);
    f.setTime(error.retryAt);
    f.engine.resumeScan();
    assert.equal(f.engine.job, job);
    await job;
    assert.equal(f.engine.state.scanComplete, true);
    assert.deepEqual(f.calls.map(call => call.action), ['connect', 'projects', 'list', 'identity']);
    assert.equal(f.patches().length, 0);
  });

  test('canceling a paused inventory releases the wait without leaving an approval', async () => {
    const entered = deferred();
    const f = fixture();
    f.api.onList = async ({ signal }) => {
      const pause = f.api.onScanPause(rateError(), signal);
      entered.resolve();
      await pause;
      return f.api.normal;
    };
    f.engine.startScan();
    await entered.promise;
    f.engine.cancel();
    await f.engine.job;
    assert.equal(f.engine.state.phase, 'idle');
    assert.equal(f.engine.state.inventoryComplete, false);
    assert.equal(f.engine.state.scanComplete, false);
    assert.equal(f.engine.state.completedScan, false);
    assert.equal(f.engine.pendingScanPause, null);
    assert.throws(() => f.engine.startRefreshReview({ scanId: 'missing' }), error => error.code === 'STALE');
    assert.equal(f.patches().length, 0);
  });

  test('cancellation at the final identity response still prevents scan completion', async () => {
    const f = fixture();
    f.api.onIdentity = async () => { f.engine.cancel(); };
    await f.scan();
    assert.equal(f.engine.state.phase, 'idle');
    assert.equal(f.engine.state.inventoryComplete, false);
    assert.equal(f.engine.state.scanComplete, false);
    assert.equal(f.engine.state.completedScan, false);
    assert.equal(f.engine.state.scanId, null);
    assert.equal(f.patches().length, 0);
  });
});

describe('approval renewal preserves the complete inventory', () => {
  test('refresh renews all 167 matches using only identity verification and frozen rules', async () => {
    const f = fixture({ normal: Array.from({ length: 167 }, (_, index) => row(idFor(index + 1))) });
    await f.scan();
    const scanId = f.engine.state.scanId;
    const records = f.engine.state.records;
    const policy = f.engine.policy;
    f.setTime(NOW + 31 * 60 * 1000);
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId }), error => error.code === 'STALE');
    const before = f.calls.length;
    f.engine.startRefreshReview({ scanId, keepPinned: false, keepProjects: false, minAgeDays: 0 });
    await f.engine.job;
    assert.deepEqual(f.calls.slice(before).map(call => call.action), ['identity']);
    assert.equal(f.engine.state.records, records);
    assert.equal(f.engine.policy, policy);
    assert.notEqual(f.engine.state.scanId, scanId);
    assert.equal(f.engine.state.reviewExpiresAt, NOW + 61 * 60 * 1000);
    assert.equal(f.engine.state.reviewReason, 'refreshed');
    assert.equal(f.engine.state.scanComplete, true);
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.engine.state.records.filter(record => record.classification === 'eligible').length, 167);
    assert.equal(f.api.capacityCalls, 0);
    assert.equal(f.patches().length, 0);
  });

  test('a healthy deletion can renew the saved inventory without reusing its consumed approval', async () => {
    const f = fixture();
    await f.scan();
    const firstScan = f.engine.state.scanId;
    await f.remove([A]);
    assert.equal(f.engine.state.scanComplete, true);
    assert.equal(f.engine.state.completedScan, false);
    const before = f.calls.length;
    await f.refreshReview();
    assert.deepEqual(f.calls.slice(before).map(call => call.action), ['identity']);
    assert.notEqual(f.engine.state.scanId, firstScan);
    assert.equal(f.record(A).result, 'deleted');
    assert.equal(f.record(B).classification, 'eligible');
    assert.throws(() => f.engine.startDelete({ ids: [B], scanId: firstScan }), error => error.code === 'STALE');
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: f.engine.state.scanId }), error => error.code === 'SELECTION');
    assert.deepEqual(f.patches().map(call => call.id), [A]);
    await f.remove([B]);
    assert.deepEqual(f.patches().map(call => call.id), [A, B]);
  });

  test('refresh still requires the correct account, token, complete scan, and frozen rules', async () => {
    for (const tamper of [
      f => { f.api.token = null; },
      f => { f.engine.state.scanComplete = false; },
      f => { f.engine.state.inventoryComplete = false; },
      f => { f.api.publicAccount = () => ({ id: 'different-account' }); },
      f => { f.engine.policy = { ...f.engine.policy }; }
    ]) {
      const f = fixture();
      await f.scan();
      const before = f.calls.length;
      assert.throws(() => f.engine.startRefreshReview({ scanId: 'wrong' }), error => error.code === 'STALE');
      tamper(f);
      assert.throws(() => f.engine.startRefreshReview({ scanId: f.engine.state.scanId }), SafetyError);
      assert.equal(f.calls.length, before);
      assert.equal(f.patches().length, 0);
    }
  });
});

describe('detail-only restrictions are enforced immediately before deletion', () => {
  for (const [label, detail, expected] of [
    ['pinned', row(A, { is_starred: true }), 'protected'],
    ['Project association', row(A, { gizmo_id: 'g-p-current' }), 'protected'],
    ['recent activity', row(A, { update_time: NOW - DAY }), 'protected'],
    ['unknown metadata', { id: A, title: 'Incomplete current metadata' }, 'unverified']
  ]) {
    test(`${label} in current details blocks PATCH even when inventory metadata matches`, async () => {
      const f = fixture({ normal: [row(A)] });
      f.api.details.set(A, detail);
      await f.scan();
      assert.equal(f.record(A).classification, 'eligible');
      assert.equal(f.calls.some(call => call.action === 'get'), false);
      await f.remove([A]);
      assert.equal(f.record(A).classification, expected);
      assert.equal(f.record(A).result, 'skipped');
      assert.deepEqual(f.calls.filter(call => call.action === 'get').map(call => call.id), [A]);
      assert.equal(f.patches().length, 0);
    });
  }
});

describe('pinned and recent chats are excluded by the engine', () => {
  test('the default policy stays at 30 days and the controller advertises version 1.6.0', async () => {
    const f = fixture();
    const state = await f.scan();
    assert.equal(state.version, '1.6.0');
    assert.equal(state.minAgeDays, 30);
    assert.equal(state.cutoffAt, new Date(NOW - 30 * DAY).toISOString());
  });

  test('pinned chats are protected even when very old and outside Projects', async () => {
    const f = fixture({ normal: [row(A, { is_starred: true }), row(B, { pinned_time: '2020-01-01T00:00:00Z' })] });
    await f.scan();
    for (const id of [A, B]) {
      assert.equal(f.record(id).classification, 'protected');
      assert.throws(() => f.engine.startDelete({ ids: [id], scanId: f.engine.state.scanId }), SafetyError);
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
    f.engine.startDelete({ ids: [A], scanId: f.engine.state.scanId, minAgeDays: 0, cutoffAt: new Date(NOW + 100 * DAY).toISOString() });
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
    for (const id of [B, C]) assert.throws(() => f.engine.startDelete({ ids: [id], scanId: f.engine.state.scanId }), error => error.code === 'SELECTION');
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

describe('server cooldowns remain hard stops during deletion', () => {
  test('an actual server cooldown before submission remains a hard stop', async () => {
    const f = fixture();
    await f.scan();
    f.api.onSubmitGate = async () => { throw rateError(); };
    await f.remove([A]);
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.record(A).result, 'failed');
    assert.equal(f.engine.state.errorCode, 'RATE_LIMIT');
    assert.throws(() => f.engine.startRefreshReview({ scanId: f.engine.state.scanId }), error => error.code === 'STALE');
    assert.equal(f.patches().length, 0);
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
    f.engine.startDelete({ ids: [A, B], scanId: f.engine.state.scanId, keepPinned: false, keepProjects: false });
    await f.engine.job;
    assert.equal(f.engine.policy.keepPinned, true);
    assert.equal(f.engine.policy.keepProjects, true);
    assert.equal(f.record(A).result, 'skipped');
    assert.equal(f.record(B).result, 'skipped');
    assert.equal(f.patches().length, 0);
  });
});

describe('review and approval are bound to exact selected IDs', () => {
  test('rejects stale scans and empty, duplicate, unknown, or protected selections', async () => {
    const f = fixture({ normal: [row(A), row(B, { gizmo_id: 'g-p-project' })] });
    await f.scan();
    const scanId = f.engine.state.scanId;
    for (const command of [
      { ids: [A], scanId: 'wrong' },
      { ids: [], scanId },
      { ids: [A, A], scanId },
      { ids: [C], scanId },
      { ids: [B], scanId }
    ]) assert.throws(() => f.engine.startDelete(command), SafetyError);
    assert.equal(f.engine.state.phase, 'ready');
    assert.equal(f.patches().length, 0);
  });

  test('expired or backward-clock approvals require another scan', async () => {
    const f = fixture();
    await f.scan();
    const command = { ids: [A], scanId: f.engine.state.scanId };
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
    assert.throws(() => f.engine.startDelete({ ids: [B], scanId }), error => error.code === 'STALE');
  });

  test('a workspace switch after scanning blocks the batch synchronously', async () => {
    const f = fixture();
    await f.scan();
    f.api.contextError = new ApiError('Workspace changed', 'ACCOUNT');
    assert.throws(() => f.engine.startDelete({ ids: [A], scanId: f.engine.state.scanId }), error => error.code === 'ACCOUNT');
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
    f.engine.startDelete({ ids: [A, B], scanId: f.engine.state.scanId });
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
    assert.throws(() => f.engine.startRefreshReview({ scanId: f.engine.state.scanId }), error => error.code === 'STALE');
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
    f.engine.startDelete({ ids: [A, B], scanId: f.engine.state.scanId });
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
