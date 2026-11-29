'use strict';

// Exercises the shipped UI through its DOM listeners. No browser, account, or network access.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'app.html'), 'utf8');
const source = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const NOW = Date.UTC(2026, 10, 28, 12);
const MINUTE = 60_000;

function fixture(overrides = {}) {
  const records = Array.from({ length: 12 }, (_, i) => ({
    id: `private-chat-${i}`, title: `Private title ${i}`, updatedAt: '2025-01-01T00:00:00.000Z',
    archived: false, pinned: false, classification: 'eligible', reason: 'Loaded inventory matches the saved rules.', result: null,
  }));
  return {
    version: '1.6.0', phase: 'ready', scanId: 'private-review',
    account: { label: 'Private account', email: 'private@example.test', id: 'private-account-id' },
    progress: { current: 12, total: 12, message: 'Protecting Project: PRIVATE_PROJECT' }, records, events: [],
    error: null, errorCode: null, retryAt: null, pause: null, pendingCount: 0,
    scanComplete: true, inventoryComplete: true, operationCompleted: false,
    reviewReason: 'complete', reviewExpiresAt: NOW + 30 * MINUTE,
    historyNotice: null, includeArchived: false, keepPinned: true, keepProjects: true,
    completedScan: true, minAgeDays: 30, cutoffAt: '2026-10-29T12:00:00.000Z', ...overrides,
  };
}

class Element {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase(); this.id = id; this.children = []; this.listeners = new Map();
    this.value = ''; this.checked = false; this.hidden = false; this.disabled = false;
    this.textContent = ''; this.dataset = {}; this.attributes = {}; this.queries = new Map();
    this.className = ''; this.open = false;
    this.classList = { toggle: () => {}, add: () => {}, remove: () => {} };
  }
  append(...items) { for (const item of items) this.children.push(...(item.tagName === 'FRAGMENT' ? item.children : [item])); }
  replaceChildren(...items) { this.children = []; this.append(...items); }
  addEventListener(name, fn) { if (!this.listeners.has(name)) this.listeners.set(name, []); this.listeners.get(name).push(fn); }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  removeAttribute(key) { delete this.attributes[key]; }
  querySelector(key) { if (!this.queries.has(key)) this.queries.set(key, new Element()); return this.queries.get(key); }
  focus() {} select() {} remove() {}
  showModal() { this.open = true; }
  close() { this.open = false; for (const fn of this.listeners.get('close') || []) fn({ target: this }); }
  async trigger(name, extra = {}) {
    const event = { target: this, preventDefault() {}, ...extra };
    for (const fn of this.listeners.get(name) || []) await fn(event);
  }
  async click() { if (!this.disabled) await this.trigger('click'); }
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

async function harness(initial = fixture(), options = {}) {
  const elements = new Map();
  for (const match of html.matchAll(/<([\w-]+)([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    const el = new Element(match[1], match[3]);
    el.checked = /\bchecked\b/.test(match[2]); el.hidden = /\bhidden\b/.test(match[2]); el.disabled = /\bdisabled\b/.test(match[2]);
    el.dataset.tab = match[2].match(/data-tab="([^"]+)"/)?.[1];
    elements.set(el.id, el);
  }
  elements.get('minimum-age').value = '30';
  const timers = [];
  let now = NOW;
  let backend = clone(initial);
  let sequence = 0;
  const messages = []; const copied = []; const blobs = []; const windowListeners = new Map();
  const document = {
    getElementById(id) { assert.ok(elements.has(id), `Unknown shipped element: ${id}`); return elements.get(id); },
    createElement: (tag) => new Element(tag), createDocumentFragment: () => new Element('fragment'),
    querySelectorAll: () => [...elements.values()].filter((el) => el.dataset.tab),
    querySelector: () => new Element(), body: new Element('body'),
  };
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  class LocalURL extends URL {
    static createObjectURL(blob) { blobs.push(blob); return 'blob:local-test'; }
    static revokeObjectURL() {}
  }
  const api = {
    el: (id) => document.getElementById(id), has: (id) => elements.has(id), messages, copied, blobs,
    get backend() { return backend; },
    setBackend(value) { backend = clone(value); },
    async click(id) { await api.el(id).click(); await settle(); },
    async input(id, value) { api.el(id).value = value; await api.el(id).trigger('input'); await settle(); },
    async submit() { await api.el('delete-form').trigger('submit'); await settle(); },
    async tick(ms) {
      now += ms;
      const localTimers = timers.filter((timer) => timer.active && timer.ms === 1000);
      for (const timer of localTimers) { timer.active = false; await timer.fn(); }
      await settle();
    },
    async poll() {
      const timer = timers.find((entry) => entry.active && [1200, 4000].includes(entry.ms));
      assert.ok(timer, 'A local state poll must be scheduled'); timer.active = false; await timer.fn(); await settle();
    },
    async selectAndOpen() { await api.click('select-visible'); await api.click('review-delete-button'); },
    actionCalls: () => messages.filter((message) => message.action !== 'GET_STATE'),
  };
  const context = {
    document, location: { search: options.demo ? '?demo=1' : '?tab=7' }, URLSearchParams, URL: LocalURL, Blob, Date: ClockDate,
    setTimeout(fn, ms) { const entry = { fn, ms, active: true }; timers.push(entry); return entry; },
    clearTimeout(timer) { if (timer) timer.active = false; },
    window: { addEventListener: (key, fn) => windowListeners.set(key, fn), scrollTo() {} },
    matchMedia: () => ({ matches: false }),
    navigator: { clipboard: options.clipboardUnavailable ? null : { async writeText(value) { copied.push(value); } } },
    fetch() { throw new Error('The UI must never make account requests'); },
    chrome: { tabs: { async sendMessage(tabId, message) {
      messages.push({ tabId, ...clone(message) });
      const custom = options.onMessage ? await options.onMessage(message, api) : undefined;
      if (custom) return clone(custom);
      assert.ok(['GET_STATE', 'START_SCAN', 'RESUME_SCAN', 'REFRESH_REVIEW', 'DELETE', 'CANCEL'].includes(message.action), 'Only the inventory-first actions are available');
      if (message.action === 'REFRESH_REVIEW') backend = { ...backend, phase: 'ready', completedScan: true, operationCompleted: false,
        error: null, errorCode: null, retryAt: null, scanId: `private-refreshed-${++sequence}`, reviewReason: 'refreshed', reviewExpiresAt: now + 30 * MINUTE };
      if (message.action === 'DELETE') backend = { ...backend, phase: 'deleting' };
      if (message.action === 'RESUME_SCAN') backend = { ...backend, phase: 'scanning', completedScan: false, pause: null, errorCode: null, retryAt: null }; 
      return { ok: true, state: clone(backend) };
    } } },
  };
  vm.runInNewContext(source, context, { filename: 'app.js' });
  await settle();
  return api;
}

test('all 167 eligible chats can be selected and sent in one DELETE without a typed phrase', async () => {
  const records = Array.from({ length: 167 }, (_, index) => ({ ...fixture().records[0], id: `chat-${index}`, title: `Full history chat ${index}` }));
  const h = await harness(fixture({ records }));
  assert.equal(h.el('count-eligible').textContent, '167');
  assert.equal(h.el('chat-rows').children.length, 167);
  assert.match(h.el('review-subtitle').textContent, /all 167 loaded chats classified/);
  assert.match(h.el('phase-badge').textContent, /Scan complete/);
  for (const id of ['tab-pending', 'count-pending', 'continue-scan-button', 'review-checked-button', 'pause-review-checked-button', 'confirmation-input', 'confirmation-phrase']) {
    assert.equal(h.has(id), false, `${id} must not remain in the bulk-deletion UI`);
  }
  assert.equal(h.actionCalls().length, 0);
  await h.selectAndOpen();
  assert.equal(h.el('selected-count').textContent, '167 chats selected');
  assert.equal(h.el('chat-rows').children.length, 167);
  assert.equal(h.el('dialog-count').textContent, '167');
  assert.equal(h.el('delete-dialog').open, true);
  assert.equal(h.el('confirm-delete').disabled, false, 'The normal Delete button needs no typed phrase');
  await h.poll();
  assert.equal(h.el('selected-count').textContent, '167 chats selected', 'A state refresh must not trim the selection');
  assert.equal(h.el('confirm-delete').disabled, false);
  await h.submit();
  assert.deepEqual(h.actionCalls().map((call) => call.action), ['DELETE']);
  assert.deepEqual(h.actionCalls()[0].ids, records.map((record) => record.id));
  assert.equal(h.actionCalls()[0].scanId, 'private-review');
  assert.deepEqual(Object.keys(h.actionCalls()[0]).sort(), ['action', 'channel', 'clientVersion', 'ids', 'scanId', 'tabId']);
});

test('partial or malformed completion flags never show a completed review or enable selection', async () => {
  const changes = [
    { scanComplete: false }, { scanComplete: undefined }, { inventoryComplete: false },
    { completedScan: false }, { pendingCount: 157 }, { pendingCount: '0' }, { pendingCount: undefined },
    { records: [{ ...fixture().records[0], classification: 'pending' }], pendingCount: 0 },
    { records: [{ ...fixture().records[0], classification: 'unknown' }] }, { records: null }, { records: [null] },
  ];
  for (const change of changes) {
    const h = await harness(fixture(change));
    assert.equal(h.el('select-visible').disabled, true, JSON.stringify(change));
    assert.equal(h.el('review-delete-button').disabled, true);
    assert.equal(h.el('refresh-review-button').hidden, true);
    assert.equal(h.el('phase-badge').textContent, 'Scan incomplete');
    assert.equal(h.el('review-guidance').hidden, true);
    assert.doesNotMatch(h.el('review-subtitle').textContent, /Scan complete/);
    await h.selectAndOpen(); await h.submit();
    assert.equal(h.actionCalls().length, 0);
  }
});

test('a paused inventory is visibly incomplete and only resumes manually after its wait', async () => {
  const h = await harness(fixture({ phase: 'paused', scanId: null, completedScan: false,
    scanComplete: false, inventoryComplete: false, reviewExpiresAt: null,
    errorCode: 'RATE_LIMIT', retryAt: NOW + MINUTE,
    pause: { code: 'RATE_LIMIT', until: NOW + MINUTE, message: 'ChatGPT rate limit' } }));
  assert.match(h.el('pause-heading').textContent, /Scan paused.*inventory incomplete/);
  assert.match(h.el('pause-message').textContent, /12 chats loaded so far/);
  assert.equal(h.el('resume-button').disabled, true);
  assert.equal(h.el('select-visible').disabled, true);
  assert.equal(h.el('count-eligible').textContent, '—');
  assert.equal(h.el('chat-rows').children.length, 0);
  assert.match(h.el('pause-help').textContent, /messaging is affected/);
  const beforeTick = h.messages.length;
  await h.tick(MINUTE);
  assert.equal(h.messages.length, beforeTick);
  assert.equal(h.el('resume-button').disabled, false);
  assert.equal(h.el('select-visible').disabled, true);
  await h.click('resume-button');
  assert.deepEqual(h.actionCalls().map((call) => call.action), ['RESUME_SCAN']);
  assert.equal(h.actionCalls()[0].scanId, null);
  assert.equal(h.el('select-visible').disabled, true);
});

test('a completed review remains locally selectable during RATE_LIMIT, with no timed deletion', async () => {
  const h = await harness(fixture({ errorCode: 'RATE_LIMIT', retryAt: NOW + MINUTE, error: 'ChatGPT rate limit' }));
  assert.equal(h.el('select-visible').disabled, false);
  assert.match(h.el('notice-title').textContent, /ChatGPT limited requests/);
  assert.match(h.el('notice-message').textContent, /messaging is affected/);
  await h.selectAndOpen();
  assert.equal(h.el('delete-dialog').open, true);
  assert.equal(h.el('confirm-delete').disabled, true);
  await h.submit();
  assert.equal(h.actionCalls().length, 0);
  const beforeTick = h.messages.length;
  await h.tick(MINUTE);
  assert.equal(h.messages.length, beforeTick);
  assert.equal(h.el('confirm-delete').disabled, false);
  assert.equal(h.actionCalls().length, 0, 'An elapsed wait never starts deletion');
  await h.submit();
  assert.deepEqual(h.actionCalls().map((call) => call.action), ['DELETE']);
  assert.equal(h.actionCalls()[0].ids.length, 12);
});

test('actual RATE_LIMIT retains separate ChatGPT guidance on completed and paused inventories', async () => {
  const h = await harness(fixture({ errorCode: 'RATE_LIMIT', retryAt: NOW + MINUTE }));
  assert.equal(h.el('notice-title').textContent, 'ChatGPT limited requests');
  assert.match(h.el('notice-message').textContent, /messaging is affected/);
  assert.equal(h.el('select-visible').disabled, false);
  await h.selectAndOpen();
  assert.equal(h.el('delete-dialog').open, true);
  const paused = await harness(fixture({ phase: 'paused', scanComplete: false, inventoryComplete: false,
    pause: { code: 'RATE_LIMIT', until: NOW + MINUTE }, errorCode: 'RATE_LIMIT', retryAt: NOW + MINUTE }));
  assert.match(paused.el('pause-heading').textContent, /incomplete/);
  assert.match(paused.el('pause-help').textContent, /messaging is affected/);
  assert.equal(paused.el('select-visible').disabled, true);
});

test('identity-only refresh renews an expired completed review and preserves every saved row', async () => {
  const h = await harness(fixture({ reviewExpiresAt: NOW - 1 }));
  const originalRecords = clone(h.backend.records);
  await h.selectAndOpen();
  assert.equal(h.el('confirm-delete').disabled, true);
  assert.equal(h.el('dialog-refresh-review').hidden, false);
  assert.equal(h.el('dialog-refresh-review').disabled, false);
  await h.click('dialog-refresh-review');
  assert.deepEqual(h.actionCalls().map((call) => call.action), ['REFRESH_REVIEW']);
  assert.deepEqual(h.backend.records, originalRecords);
  assert.equal(h.backend.pendingCount, 0);
  assert.equal(h.el('selection-bar').hidden, true);
  assert.equal(h.el('delete-dialog').open, false);
  assert.equal(h.el('chat-rows').children.length, 12);
});

test('review expiry is enforced both by the local clock and by fresh DELETE preflight', async () => {
  const timed = await harness(fixture({ reviewExpiresAt: NOW + 1000 }));
  await timed.selectAndOpen();
  assert.equal(timed.el('confirm-delete').disabled, false);
  const beforeTick = timed.messages.length;
  await timed.tick(1000);
  assert.equal(timed.messages.length, beforeTick);
  assert.equal(timed.el('confirm-delete').disabled, true);
  assert.equal(timed.el('review-delete-button').disabled, false);
  assert.equal(timed.el('dialog-refresh-review').hidden, false);
  const changed = await harness();
  await changed.selectAndOpen();
  changed.setBackend({ ...changed.backend, reviewExpiresAt: NOW - 1 });
  await changed.submit();
  assert.equal(changed.actionCalls().length, 0);
  assert.match(changed.el('notice-message').textContent, /expired/);
});

test('only a healthy completed deletion can reopen remaining chats, with a distinct completion label', async () => {
  const h = await harness(fixture({ phase: 'done', operationCompleted: true }));
  assert.equal(h.el('phase-badge').textContent, 'Deletion finished');
  assert.equal(h.el('refresh-review-button').textContent, 'Review remaining chats');
  await h.click('refresh-review-button');
  assert.deepEqual(h.actionCalls().map((call) => call.action), ['REFRESH_REVIEW']);
  for (const state of [fixture({ phase: 'done', operationCompleted: false }), fixture({ phase: 'error', error: 'Failed operation' })]) {
    const invalid = await harness(state);
    assert.equal(invalid.el('refresh-review-button').hidden, true);
    await invalid.click('refresh-review-button');
    assert.equal(invalid.actionCalls().length, 0);
  }
});

test('fresh version, policy, and completion preflights reject both deletion and renewal', async () => {
  for (const action of ['DELETE', 'REFRESH_REVIEW']) {
    for (const change of [{ version: '1.5.0' }, { scanId: 'different-review' }, { keepPinned: false }, { scanComplete: false }, { inventoryComplete: false }, { pendingCount: 157 }]) {
      const h = await harness();
      if (action === 'DELETE') { await h.selectAndOpen(); }
      h.setBackend({ ...h.backend, ...change });
      if (action === 'DELETE') await h.submit();
      else await h.click('refresh-review-button');
      assert.equal(h.actionCalls().length, 0, `${action} must not use incompatible fresh state ${JSON.stringify(change)}`);
    }
  }
});

test('fresh global deadlines cannot be bypassed by previously enabled deletion or refresh controls', async () => {
  for (const action of ['DELETE', 'REFRESH_REVIEW']) {
    const h = await harness();
    if (action === 'DELETE') { await h.selectAndOpen(); }
    h.setBackend({ ...h.backend, errorCode: 'RATE_LIMIT', retryAt: NOW + MINUTE });
    if (action === 'DELETE') await h.submit();
    else await h.click('refresh-review-button');
    assert.equal(h.actionCalls().length, 0);
    assert.equal(h.el('review-delete-button').disabled, false, 'Completed local review stays available');
  }
});

test('required pin evidence and excluded/unclassified rows remain outside kept-pin deletion selections', async () => {
  const records = [
    { id: 'eligible-false', title: 'Allowed', classification: 'eligible', pinned: false },
    { id: 'eligible-null', title: 'No pin evidence', classification: 'eligible', pinned: null },
    { id: 'eligible-true', title: 'Pinned', classification: 'eligible', pinned: true },
    { id: 'excluded', title: 'Excluded', classification: 'protected', pinned: false },
    { id: 'unverified', title: 'Unknown', classification: 'unverified', pinned: false },
  ];
  const h = await harness(fixture({ records }));
  await h.selectAndOpen(); await h.submit();
  assert.deepEqual(h.actionCalls()[0].ids, ['eligible-false']);
  const allowed = await harness(fixture({ records, keepPinned: false }));
  await allowed.selectAndOpen(); await allowed.submit();
  assert.deepEqual(allowed.actionCalls()[0].ids, ['eligible-false', 'eligible-null', 'eligible-true']);
});

test('diagnostics remain anonymous and local with complete-inventory fields and clipboard fallback', async () => {
  for (const clipboardUnavailable of [false, true]) {
    const initial = fixture({ reviewReason: 'PRIVATE_REVIEW_REASON', errorCode: 'PRIVATE_ERROR_CODE',
      error: 'Private raw error', events: [{ message: 'Protecting Project: PRIVATE_PROJECT', kind: 'info' }] });
    initial.records.push({ id: 'private-unverified-id', title: 'PRIVATE_TITLE', classification: 'unverified', reason: 'Inside Project: PRIVATE_PROJECT' });
    const h = await harness(initial, { clipboardUnavailable });
    const beforeCopy = h.messages.length;
    await h.click('diagnostics-button');
    assert.equal(h.messages.length, beforeCopy);
    const diagnosticText = clipboardUnavailable ? h.el('diagnostics-output').value : h.copied[0];
    assert.doesNotMatch(diagnosticText, /PRIVATE|private|@|\d{4}-\d{2}-\d{2}|chatgpt\.com/);
    const diagnostic = JSON.parse(diagnosticText);
    assert.equal(diagnostic.uiVersion, '1.6.0');
    assert.equal(diagnostic.reviewReason, null); assert.equal(diagnostic.errorCode, 'OTHER');
    assert.equal(diagnostic.scanComplete, true); assert.equal(diagnostic.inventoryConsistent, true);
    assert.equal(diagnostic.reviewCurrent, true);
    assert.equal(Object.hasOwn(diagnostic, 'waitingForScanCapacity'), false);
    assert.deepEqual(diagnostic.couldNotClassifyReasons, [{ category: 'Other check unavailable', count: 1 }]);
  }
});

test('export records full inventory completion and eligibility basis while scan-control changes stay separate', async () => {
  const h = await harness(fixture({ keepPinned: false, keepProjects: false }));
  h.el('keep-pinned').checked = true; h.el('keep-projects').checked = true;
  h.el('minimum-age').value = '1'; await h.el('minimum-age').trigger('change');
  assert.match(h.el('scan-policy-summary').textContent, /Pinned chats allowed.*Projects \/ custom GPTs allowed.*30 days/);
  await h.click('export-button');
  const report = JSON.parse(await h.blobs[0].text());
  assert.equal(report.version, '1.6.0'); assert.equal(report.minAgeDays, 30);
  assert.equal(report.policy.pinnedChatsProtected, false);
  assert.equal(report.policy.projectAndCustomGPTChatsProtected, false);
  assert.equal(report.scanComplete, true); assert.equal(report.pendingCount, 0);
  assert.equal(report.requestControls.minimumStartSpacingSeconds, 1);
  assert.equal(report.requestControls.sequential, true);
  assert.equal(report.requestControls.rateLimitFallbackSeconds, 60);
  assert.equal(report.requestControls.autoDeleteRetry, false);
  assert.equal(Object.hasOwn(report.requestControls, 'maxRequestsPerHour'), false);
  assert.equal(Object.hasOwn(report, 'deletionBatchLimit'), false);
  assert.match(report.eligibilityBasis, /loaded history.*fresh verification before deletion/);
  assert.equal(Object.hasOwn(report, 'scanRetryAt'), false);
});

test('demo shows more than ten eligible chats with no pending backlog and remains unable to connect or delete', async () => {
  const h = await harness(fixture(), { demo: true });
  assert.ok(Number(h.el('count-eligible').textContent) > 10);
  assert.equal(h.el('chat-rows').children.length, Number(h.el('count-eligible').textContent));
  await h.click('refresh-review-button'); await h.selectAndOpen(); await h.submit();
  assert.equal(h.el('confirm-delete').disabled, true);
  await h.click('export-button');
  const report = JSON.parse(await h.blobs[0].text());
  assert.equal(report.pendingCount, 0);
  assert.equal(report.conversations.some((record) => record.classification === 'pending'), false);
  assert.equal(h.messages.length, 0);
});

