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
    archived: false, pinned: false, classification: 'eligible', reason: 'Required checks passed.', result: null,
  }));
  records.push({ id: 'private-pending', title: 'Private pending title', classification: 'pending', pinned: false, result: null });
  return {
    version: '1.4.0', phase: 'ready', scanId: 'private-review',
    account: { label: 'Private account', email: 'private@example.test', id: 'private-account-id' },
    progress: { current: 12, total: 13, message: 'Protecting Project: PRIVATE_PROJECT' }, records, events: [],
    error: null, errorCode: null, retryAt: null, pause: null, pendingCount: 1,
    inventoryComplete: true, deletionBatchLimit: 10, operationCompleted: false,
    reviewReason: 'batch-ready', scanRetryAt: null, reviewExpiresAt: NOW + 30 * MINUTE,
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
    el: (id) => document.getElementById(id), messages, copied, blobs,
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
      if (message.action === 'REVIEW_CHECKED') backend = { ...backend, phase: 'ready', completedScan: true, pause: null,
        scanId: `private-checkpoint-${++sequence}`, reviewReason: 'manual', reviewExpiresAt: now + 30 * MINUTE };
      if (message.action === 'REFRESH_REVIEW') backend = { ...backend, phase: 'ready', completedScan: true, operationCompleted: false,
        error: null, errorCode: null, retryAt: null, scanId: `private-refreshed-${++sequence}`, reviewReason: 'refreshed', reviewExpiresAt: now + 30 * MINUTE };
      if (message.action === 'DELETE') backend = { ...backend, phase: 'deleting' };
      if (message.action === 'CONTINUE_SCAN') backend = { ...backend, phase: 'scanning', completedScan: false };
      return { ok: true, state: clone(backend) };
    } } },
  };
  vm.runInNewContext(source, context, { filename: 'app.js' });
  await settle();
  return api;
}

test('local REQUEST_BUDGET permits selection and opening review, but no timed or queued deletion', async () => {
  const h = await harness(fixture({ errorCode: 'REQUEST_BUDGET', retryAt: NOW + MINUTE, error: 'Local budget' }));
  assert.equal(h.el('select-visible').disabled, false);
  assert.match(h.el('notice-title').textContent, /Project Keeper/);
  assert.doesNotMatch(h.el('notice-message').textContent, /account restriction|messaging is affected/);
  await h.selectAndOpen();
  assert.equal(h.el('delete-dialog').open, true);
  assert.match(h.el('selected-count').textContent, /^10 \/ 10/);
  await h.input('confirmation-input', 'DELETE 10');
  assert.equal(h.el('confirm-delete').disabled, true);
  await h.submit();
  assert.equal(h.actionCalls().length, 0);
  const beforeTick = h.messages.length;
  await h.tick(MINUTE);
  assert.equal(h.messages.length, beforeTick, 'Countdowns must not even poll or dispatch commands');
  assert.equal(h.el('confirm-delete').disabled, false);
  assert.equal(h.actionCalls().length, 0, 'An elapsed wait never submits the typed phrase');
  await h.submit();
  assert.deepEqual(h.actionCalls().map((call) => call.action), ['DELETE']);
  assert.equal(h.actionCalls()[0].ids.length, 10);
});

test('paused inventory can be checkpointed immediately, including a null in-progress scan ID', async () => {
  const h = await harness(fixture({ phase: 'paused', scanId: null, completedScan: false,
    reviewExpiresAt: null, errorCode: 'REQUEST_BUDGET', retryAt: NOW + 60 * MINUTE,
    pause: { code: 'REQUEST_BUDGET', until: NOW + 60 * MINUTE, message: 'Local budget' } }));
  assert.equal(h.el('pause-review-checked-button').hidden, false);
  assert.equal(h.el('pause-review-checked-button').disabled, false);
  assert.match(h.el('pause-review-checked-button').textContent, /12 eligible/);
  assert.equal(h.el('resume-button').disabled, true);
  assert.doesNotMatch(h.el('pause-help').textContent, /messaging is affected|account restriction/);
  await h.click('pause-review-checked-button');
  assert.deepEqual(h.actionCalls().map((call) => call.action), ['REVIEW_CHECKED']);
  assert.equal(h.actionCalls()[0].scanId, null);
  assert.equal(h.backend.pendingCount, 1);
  assert.equal(h.el('select-visible').disabled, false);
  assert.equal(h.el('refresh-review-button').disabled, true);
});

test('actual RATE_LIMIT keeps its separate ChatGPT wording and still allows local review', async () => {
  const h = await harness(fixture({ errorCode: 'RATE_LIMIT', retryAt: NOW + MINUTE }));
  assert.equal(h.el('notice-title').textContent, 'ChatGPT limited requests');
  assert.match(h.el('notice-message').textContent, /messaging is affected/);
  assert.equal(h.el('select-visible').disabled, false);
  await h.selectAndOpen();
  assert.equal(h.el('delete-dialog').open, true);
  assert.equal(h.el('confirm-delete').disabled, true);
});

test('deletion-reserve blocks only additional checks; a checked batch can be deleted now', async () => {
  const h = await harness(fixture({ reviewReason: 'deletion-reserve', scanRetryAt: NOW + 60 * MINUTE }));
  assert.equal(h.el('continue-scan-button').disabled, true);
  assert.equal(h.el('refresh-review-button').disabled, false);
  assert.match(h.el('review-guidance-heading').textContent, /ready for deletion/);
  await h.click('continue-scan-button');
  assert.equal(h.actionCalls().length, 0);
  await h.selectAndOpen();
  await h.input('confirmation-input', 'DELETE 10');
  assert.equal(h.el('confirm-delete').disabled, false);
  await h.submit();
  assert.deepEqual(h.actionCalls().map((call) => call.action), ['DELETE']);
});

test('checked-only refresh renews an expired review without continuing Pending checks', async () => {
  const h = await harness(fixture({ reviewExpiresAt: NOW - 1, scanRetryAt: NOW + 60 * MINUTE }));
  assert.equal(h.el('select-visible').disabled, false);
  await h.selectAndOpen();
  await h.input('confirmation-input', 'DELETE 10');
  assert.equal(h.el('confirm-delete').disabled, true);
  assert.equal(h.el('dialog-refresh-review').hidden, false);
  assert.equal(h.el('dialog-refresh-review').disabled, false);
  await h.click('dialog-refresh-review');
  assert.deepEqual(h.actionCalls().map((call) => call.action), ['REFRESH_REVIEW']);
  assert.equal(h.backend.pendingCount, 1);
  assert.equal(h.backend.records.at(-1).classification, 'pending');
  assert.equal(h.el('selection-bar').hidden, true, 'Renewal requires a new selection');
  assert.equal(h.el('delete-dialog').open, false);
  assert.equal(h.el('continue-scan-button').disabled, true);
});

test('expired review cannot be deleted even if expiry changes only in the fresh preflight', async () => {
  const h = await harness();
  await h.selectAndOpen();
  await h.input('confirmation-input', 'DELETE 10');
  assert.equal(h.el('confirm-delete').disabled, false);
  h.setBackend({ ...h.backend, reviewExpiresAt: NOW - 1 });
  await h.submit();
  assert.equal(h.actionCalls().length, 0);
  assert.match(h.el('notice-message').textContent, /expired/);
  assert.equal(h.el('refresh-review-button').disabled, false);
});

test('review expiry is enforced by the local clock without network activity', async () => {
  const h = await harness(fixture({ reviewExpiresAt: NOW + 1000 }));
  await h.selectAndOpen();
  await h.input('confirmation-input', 'DELETE 10');
  assert.equal(h.el('confirm-delete').disabled, false);
  const beforeTick = h.messages.length;
  await h.tick(1000);
  assert.equal(h.messages.length, beforeTick);
  assert.equal(h.el('confirm-delete').disabled, true);
  assert.equal(h.el('select-visible').disabled, true, 'The selected ten fill the batch, not the expiry');
  assert.equal(h.el('review-delete-button').disabled, false);
  assert.equal(h.el('dialog-refresh-review').hidden, false);
});

test('refresh and check-more controls are distinct after a healthy deletion batch', async () => {
  const h = await harness(fixture({ phase: 'done', operationCompleted: true }));
  assert.equal(h.el('refresh-review-button').textContent, 'Review remaining checked chats');
  assert.equal(h.el('continue-scan-button').textContent, 'Check more chats');
  await h.click('refresh-review-button');
  assert.deepEqual(h.actionCalls().map((call) => call.action), ['REFRESH_REVIEW']);
  assert.equal(h.backend.pendingCount, 1);
});

test('cancelled or failed deletion cannot renew or continue the saved review', async () => {
  for (const state of [fixture({ phase: 'done', operationCompleted: false }), fixture({ phase: 'error', error: 'Failed operation' })]) {
    const h = await harness(state);
    assert.equal(h.el('refresh-review-button').hidden, true);
    assert.equal(h.el('continue-scan-button').hidden, true);
    await h.click('refresh-review-button');
    await h.click('continue-scan-button');
    assert.equal(h.actionCalls().length, 0);
  }
});

test('fresh version and frozen-policy preflights reject DELETE, refresh, and additional checks', async () => {
  for (const action of ['DELETE', 'REFRESH_REVIEW', 'CONTINUE_SCAN']) {
    for (const change of [{ version: '1.3.0' }, { keepPinned: false }]) {
      const h = await harness();
      if (action === 'DELETE') { await h.selectAndOpen(); await h.input('confirmation-input', 'DELETE 10'); }
      h.setBackend({ ...h.backend, ...change });
      if (action === 'DELETE') await h.submit();
      else await h.click(action === 'REFRESH_REVIEW' ? 'refresh-review-button' : 'continue-scan-button');
      assert.equal(h.actionCalls().length, 0, `${action} must not be sent after incompatible fresh state`);
    }
  }
});

test('fresh global wait or scan reserve cannot be bypassed by earlier enabled controls', async () => {
  for (const action of ['DELETE', 'REFRESH_REVIEW', 'CONTINUE_SCAN']) {
    const h = await harness();
    if (action === 'DELETE') { await h.selectAndOpen(); await h.input('confirmation-input', 'DELETE 10'); }
    h.setBackend({ ...h.backend, errorCode: 'REQUEST_BUDGET', retryAt: NOW + MINUTE });
    if (action === 'DELETE') await h.submit();
    else await h.click(action === 'REFRESH_REVIEW' ? 'refresh-review-button' : 'continue-scan-button');
    assert.equal(h.actionCalls().length, 0);
    assert.equal(h.el('select-visible').disabled, action === 'DELETE', 'Only a full selection disables Select visible');
  }
  const h = await harness();
  h.setBackend({ ...h.backend, scanRetryAt: NOW + MINUTE, reviewReason: 'deletion-reserve' });
  await h.click('continue-scan-button');
  assert.equal(h.actionCalls().length, 0);
  assert.equal(h.el('refresh-review-button').disabled, false);
});

test('strict pin metadata, excluded, unverified, and Pending rows cannot enter a kept-pin batch', async () => {
  const records = [
    { id: 'eligible-false', title: 'Allowed', classification: 'eligible', pinned: false },
    { id: 'eligible-null', title: 'No pin evidence', classification: 'eligible', pinned: null },
    { id: 'eligible-true', title: 'Pinned', classification: 'eligible', pinned: true },
    { id: 'excluded', title: 'Excluded', classification: 'protected', pinned: false },
    { id: 'unverified', title: 'Unknown', classification: 'unverified', pinned: false },
    { id: 'pending', title: 'Pending', classification: 'pending', pinned: false },
  ];
  const h = await harness(fixture({ records }));
  await h.selectAndOpen(); await h.input('confirmation-input', 'DELETE 1'); await h.submit();
  assert.deepEqual(h.actionCalls()[0].ids, ['eligible-false']);
  const allowed = await harness(fixture({ records, keepPinned: false }));
  await allowed.selectAndOpen(); await allowed.input('confirmation-input', 'DELETE 3'); await allowed.submit();
  assert.deepEqual(allowed.actionCalls()[0].ids, ['eligible-false', 'eligible-null', 'eligible-true']);
});

test('diagnostics stay anonymous and local, including the new review status fields and clipboard fallback', async () => {
  for (const clipboardUnavailable of [false, true]) {
    const initial = fixture({ reviewReason: 'PRIVATE_REVIEW_REASON', errorCode: 'PRIVATE_ERROR_CODE',
      error: 'Private raw error', scanRetryAt: NOW + MINUTE,
      events: [{ message: 'Protecting Project: PRIVATE_PROJECT', kind: 'info' }] });
    initial.records.push({ id: 'private-unverified-id', title: 'PRIVATE_TITLE', classification: 'unverified', reason: 'Inside Project: PRIVATE_PROJECT' });
    const h = await harness(initial, { clipboardUnavailable });
    const count = h.messages.length;
    await h.click('diagnostics-button');
    assert.equal(h.messages.length, count);
    const diagnosticText = clipboardUnavailable ? h.el('diagnostics-output').value : h.copied[0];
    assert.doesNotMatch(diagnosticText, /PRIVATE|private|@|\d{4}-\d{2}-\d{2}|chatgpt\.com|1700/);
    const diagnostic = JSON.parse(diagnosticText);
    assert.equal(diagnostic.uiVersion, '1.4.0');
    assert.equal(diagnostic.reviewReason, null);
    assert.equal(diagnostic.errorCode, 'OTHER');
    assert.equal(diagnostic.checkedReviewCurrent, true);
    assert.equal(diagnostic.waitingForScanCapacity, true);
    assert.deepEqual(diagnostic.couldNotCheckReasons, [{ category: 'Other check unavailable', count: 1 }]);
  }
});

test('export includes fixed policy and new review deadlines; controls apply only to the next scan', async () => {
  const h = await harness(fixture({ keepPinned: false, keepProjects: false, reviewReason: 'deletion-reserve', scanRetryAt: NOW + MINUTE }));
  h.el('keep-pinned').checked = true; h.el('keep-projects').checked = true;
  h.el('minimum-age').value = '1'; await h.el('minimum-age').trigger('change');
  assert.match(h.el('scan-policy-summary').textContent, /Pinned chats allowed.*Projects \/ custom GPTs allowed.*30 days/);
  await h.click('export-button');
  const report = JSON.parse(await h.blobs[0].text());
  assert.equal(report.version, '1.4.0'); assert.equal(report.minAgeDays, 30);
  assert.equal(report.policy.pinnedChatsProtected, false);
  assert.equal(report.policy.projectAndCustomGPTChatsProtected, false);
  assert.equal(report.reviewReason, 'deletion-reserve');
  assert.equal(report.scanRetryAt, NOW + MINUTE); assert.equal(report.reviewExpiresAt, NOW + 30 * MINUTE);
});

test('demo refresh and more-check actions remain isolated and cannot delete', async () => {
  const h = await harness(fixture(), { demo: true });
  await h.click('refresh-review-button'); await h.click('continue-scan-button');
  await h.selectAndOpen(); await h.input('confirmation-input', 'DELETE 10'); await h.submit();
  assert.equal(h.el('confirm-delete').disabled, true);
  assert.equal(h.messages.length, 0);
});
