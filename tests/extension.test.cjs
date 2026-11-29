'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { SafetyError } = require('../lib/safety.js');

const root = path.resolve(__dirname, '..');
const backgroundSource = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
const ID = 'abcdefghijklmnopabcdefghijklmnop';
const CLIENT_VERSION = '1.4.0';
const extensionURL = resource => `chrome-extension://${ID}/${resource.replace(/^\/+/, '')}`;
const plain = value => JSON.parse(JSON.stringify(value));

function backgroundFixture({ failInjection = false } = {}) {
  let listener;
  const messageListeners = [];
  const storage = {};
  const injections = [];
  const tabs = [];
  const context = vm.createContext({
    URL,
    importScripts: (...files) => {
      for (const file of files) vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
    },
    chrome: {
      action: { onClicked: { addListener: callback => { listener = callback; } } },
      runtime: { id: ID, getURL: extensionURL, onMessage: { addListener: callback => { messageListeners.push(callback); } } },
      storage: { local: {
        get: async key => ({ [key]: storage[key] }),
        set: async values => { Object.assign(storage, plain(values)); }
      } },
      scripting: { executeScript: async options => {
        injections.push(plain(options));
        if (failInjection) throw new Error('Injection unavailable');
      } },
      tabs: { create: async options => { tabs.push(plain(options)); return { id: 50 }; } }
    }
  });
  vm.runInContext(backgroundSource, context, { filename: 'background.js' });
  return { injections, tabs, storage, click: tab => listener(tab),
    message: (message, sender) => new Promise(resolve => {
      const result = messageListeners[0](message, sender, response => { resolve({ response: plain(response) }); });
      if (result !== true) resolve({ response: undefined });
    })
  };
}

function contentFixture(options = {}) {
  const listeners = [];
  const events = new Map();
  const calls = [];
  const locks = [];
  let engineOptions;
  let engine;
  let constructors = 0;
  class FakeEngine {
    constructor(value) { constructors++; engineOptions = value; engine = this; this.state = { version: CLIENT_VERSION, phase: 'idle', records: [], completedScan: false }; }
    startScan(value) { calls.push({ action: 'START_SCAN', args: plain(value) }); if (options.commandError) throw options.commandError; this.state.phase = 'scanning'; }
    startContinue(value) { calls.push({ action: 'CONTINUE_SCAN', args: plain(value) }); if (options.commandError) throw options.commandError; this.state.phase = 'scanning'; }
    startRefreshReview(value) { calls.push({ action: 'REFRESH_REVIEW', args: plain(value) }); if (options.commandError) throw options.commandError; this.state.phase = 'scanning'; }
    finishReview() { calls.push({ action: 'REVIEW_CHECKED' }); if (options.commandError) throw options.commandError; this.state.phase = 'ready'; }
    startDelete(value) { calls.push({ action: 'DELETE', args: plain(value) }); if (options.commandError) throw options.commandError; this.state.phase = 'deleting'; }
    resumeScan() { calls.push({ action: 'RESUME_SCAN' }); if (options.commandError) throw options.commandError; this.state.phase = 'scanning'; }
    cancel() { calls.push({ action: 'CANCEL' }); this.state.phase = 'stopping'; }
  }
  const window = {
    addEventListener: (name, callback, configuration) => { events.set(name, { callback, configuration }); }
  };
  window.top = options.iframe ? {} : window;
  const navigator = options.noLocks ? {} : {
    locks: { request: async (name, config, callback) => {
      locks.push({ name, options: plain(config) });
      return callback(options.busyLock ? null : { name });
    } }
  };
  const context = vm.createContext({
    URL, window, navigator,
    location: { origin: options.origin || 'https://chatgpt.com' },
    ProjectKeeperSafety: { SafetyError },
    ProjectKeeperApi: { ChatGPTApi: class {} },
    ProjectKeeperTraffic: { createChromeTrafficClient: () => ({ beforeRequest: async () => {}, recordRateLimit: async retryAt => ({ retryAt }), status: async () => ({ allowed: true, retryAt: 0 }) }) },
    ProjectKeeperEngine: { KeeperEngine: FakeEngine },
    chrome: { runtime: { id: ID, getURL: extensionURL, onMessage: { addListener: callback => { listeners.push(callback); } } } }
  });
  function inject() { vm.runInContext(contentSource, context, { filename: 'content.js' }); }
  inject();
  return {
    listeners, events, calls, locks, inject, context,
    get engine() { return engine; },
    get engineOptions() { return engineOptions; },
    get constructors() { return constructors; },
    message(message, sender = { id: ID, url: extensionURL('app.html?tab=7') }) {
      const responses = [];
      const result = listeners[0]?.(message, sender, response => { responses.push(plain(response)); });
      return { responses, result };
    }
  };
}

describe('extension toolbar entrypoint', () => {
  test('injects only into the clicked ChatGPT tab and binds the review page to that tab', async () => {
    const f = backgroundFixture();
    await f.click({ id: 7, url: 'https://chatgpt.com/c/example' });
    assert.equal(f.injections.length, 1);
    assert.deepEqual(f.injections[0].target, { tabId: 7 });
    assert.equal(f.injections[0].world, 'ISOLATED');
    assert.deepEqual(f.injections[0].files, ['lib/safety.js', 'lib/traffic.js', 'lib/api.js', 'lib/engine.js', 'content.js']);
    assert.deepEqual(f.tabs, [{ url: extensionURL('app.html?tab=7') }]);
  });

  test('lookalike origins, HTTP, subdomains, nonstandard ports and other pages are never injected', async () => {
    for (const url of [
      'https://chatgpt.com.evil.invalid/',
      'https://evil.invalid/?next=https://chatgpt.com',
      'http://chatgpt.com/',
      'https://subdomain.chatgpt.com/',
      'https://chatgpt.com:8443/',
      'chrome://extensions/',
      'about:blank',
      undefined
    ]) {
      const f = backgroundFixture();
      await f.click({ id: 7, url });
      assert.equal(f.injections.length, 0, `Unexpected injection for ${url}`);
      assert.deepEqual(f.tabs, [{ url: extensionURL('app.html') }]);
    }
  });

  test('a missing or non-integer clicked tab ID cannot be targeted', async () => {
    for (const id of [undefined, null, '7', 7.5]) {
      const f = backgroundFixture();
      await f.click({ id, url: 'https://chatgpt.com/' });
      assert.equal(f.injections.length, 0);
      assert.deepEqual(f.tabs, [{ url: extensionURL('app.html') }]);
    }
  });

  test('injection failure opens a disconnected review page without a target tab', async () => {
    const f = backgroundFixture({ failInjection: true });
    await f.click({ id: 7, url: 'https://chatgpt.com/' });
    assert.deepEqual(f.tabs, [{ url: extensionURL('app.html?connection=failed') }]);
  });
});

describe('service-worker request allocation is shared and restricted', () => {
  const contentSender = { id: ID, url: 'https://chatgpt.com/c/example', tab: { id: 7 }, frameId: 0 };
  const reviewSender = { id: ID, url: extensionURL('app.html?tab=7') };

  test('requests from different ChatGPT tabs share the same pacing allowance', async () => {
    const f = backgroundFixture();
    const first = await f.message({ channel: 'project-keeper-traffic', action: 'RESERVE_REQUEST' }, contentSender);
    const second = await f.message({ channel: 'project-keeper-traffic', action: 'RESERVE_REQUEST' }, { ...contentSender, tab: { id: 8 } });
    assert.equal(first.response.ok, true);
    assert.equal(first.response.state.allowed, true);
    assert.equal(second.response.state.allowed, false);
    assert.equal(second.response.state.reason, 'paced');
    assert.equal(second.response.state.remaining, 119);
  });

  test('foreign extensions, other sites, frames, and review pages cannot reserve traffic', async () => {
    const f = backgroundFixture();
    for (const sender of [
      { ...contentSender, id: 'foreign-extension' },
      { ...contentSender, url: 'https://chatgpt.com.evil.invalid/' },
      { ...contentSender, url: 'https://example.invalid/' },
      { ...contentSender, frameId: 1 },
      { ...contentSender, frameId: undefined },
      { ...contentSender, tab: undefined },
      reviewSender,
      {}
    ]) assert.equal((await f.message({ channel: 'project-keeper-traffic', action: 'RESERVE_REQUEST' }, sender)).response, undefined);
    assert.deepEqual(f.storage, {});
  });

  test('review pages may inspect traffic without spending or changing cooldowns', async () => {
    const f = backgroundFixture();
    for (let count = 0; count < 3; count++) {
      const result = await f.message({ channel: 'project-keeper-traffic', action: 'GET_TRAFFIC_STATE' }, reviewSender);
      assert.equal(result.response.ok, true);
      assert.equal(result.response.state.used, 0);
    }
    const mutation = await f.message({ channel: 'project-keeper-traffic', action: 'RATE_LIMIT', retryAt: Date.now() + 7200000 }, reviewSender);
    assert.equal(mutation.response, undefined);
    assert.deepEqual(f.storage, {});
  });

  test('the worker forwards a requested capacity forecast without spending or changing saved requests', async () => {
    const f = backgroundFixture();
    const reserved = await f.message({ channel: 'project-keeper-traffic', action: 'RESERVE_REQUEST' }, contentSender);
    assert.equal(reserved.response.state.remaining, 119);
    const before = plain(f.storage);
    const result = await f.message({ channel: 'project-keeper-traffic', action: 'GET_TRAFFIC_STATE', minimumRemaining: 120 }, reviewSender);
    assert.equal(result.response.ok, true);
    assert.equal(result.response.state.used, 1);
    assert.equal(result.response.state.capacityRetryAt, reserved.response.state.nextWindowSlotAt);
    assert.deepEqual(f.storage, before);
  });

  test('a rate limit from one authorized tab blocks all other tabs', async () => {
    const f = backgroundFixture();
    const retryAt = Date.now() + 7200000;
    const recorded = await f.message({ channel: 'project-keeper-traffic', action: 'RATE_LIMIT', retryAt }, contentSender);
    const later = await f.message({ channel: 'project-keeper-traffic', action: 'RESERVE_REQUEST' }, { ...contentSender, tab: { id: 8 } });
    assert.equal(recorded.response.state.retryAt, retryAt);
    assert.equal(later.response.state.allowed, false);
    assert.equal(later.response.state.reason, 'cooldown');
    assert.equal(later.response.state.retryAt, retryAt);
    assert.equal(later.response.state.used, 0);
  });
});

describe('content-script control boundary', () => {
  test('initializes only once in the exact ChatGPT main frame', () => {
    for (const options of [{ origin: 'https://chatgpt.com.evil.invalid' }, { origin: 'http://chatgpt.com' }, { iframe: true }]) {
      const f = contentFixture(options);
      assert.equal(f.constructors, 0);
      assert.equal(f.listeners.length, 0);
    }
    const f = contentFixture();
    const firstController = f.context.__projectKeeperController;
    f.inject();
    assert.equal(f.constructors, 1);
    assert.equal(f.listeners.length, 1);
    assert.equal(f.context.__projectKeeperController, firstController);
    assert.equal(Object.getOwnPropertyDescriptor(f.context, '__projectKeeperController').writable, false);
  });

  test('GET_STATE returns review metadata without starting work', () => {
    const f = contentFixture();
    const result = f.message({ channel: 'project-keeper', action: 'GET_STATE' });
    assert.equal(result.responses.length, 1);
    assert.equal(result.responses[0].ok, true);
    assert.equal(result.responses[0].state.phase, 'idle');
    assert.equal(f.calls.length, 0);
  });

  test('forwards scan protection choices, explicit resume, exact deletion approval and cancel commands', () => {
    const f = contentFixture();
    assert.equal(f.message({ channel: 'project-keeper', action: 'START_SCAN', clientVersion: CLIENT_VERSION, includeArchived: true, minAgeDays: 60, keepPinned: false, keepProjects: true }).responses[0].ok, true);
    assert.equal(f.message({ channel: 'project-keeper', action: 'RESUME_SCAN', clientVersion: CLIENT_VERSION }).responses[0].ok, true);
    const approval = { ids: ['00000000-0000-4000-8000-000000000001'], scanId: 'scan-1', confirmation: 'DELETE 1' };
    assert.equal(f.message({ channel: 'project-keeper', action: 'DELETE', clientVersion: CLIENT_VERSION, ...approval }).responses[0].ok, true);
    assert.equal(f.message({ channel: 'project-keeper', action: 'CANCEL' }).responses[0].ok, true);
    assert.deepEqual(f.calls, [
      { action: 'START_SCAN', args: { includeArchived: true, minAgeDays: 60, keepPinned: false, keepProjects: true } },
      { action: 'RESUME_SCAN' },
      { action: 'DELETE', args: approval },
      { action: 'CANCEL' }
    ]);
  });

  test('Continue carries only the reviewed scan identity and Review Checked carries no deletion approval', () => {
    const f = contentFixture();
    const extra = { ids: ['injected-selection'], confirmation: 'DELETE 1', keepPinned: false, keepProjects: false };
    const continued = f.message({ channel: 'project-keeper', action: 'CONTINUE_SCAN', clientVersion: CLIENT_VERSION, scanId: 'reviewed-scan-42', ...extra });
    assert.equal(continued.responses[0].ok, true);
    const reviewed = f.message({ channel: 'project-keeper', action: 'REVIEW_CHECKED', clientVersion: CLIENT_VERSION, ...extra });
    assert.equal(reviewed.responses[0].ok, true);
    assert.deepEqual(f.calls, [{ action: 'CONTINUE_SCAN', args: { scanId: 'reviewed-scan-42' } }, { action: 'REVIEW_CHECKED' }]);
  });

  test('refreshing checked chats forwards only the reviewed identity and cannot imply continued scanning or deletion', () => {
    const f = contentFixture();
    const result = f.message({ channel: 'project-keeper', action: 'REFRESH_REVIEW', clientVersion: CLIENT_VERSION,
      scanId: 'checked-review-42', ids: ['injected-selection'], confirmation: 'DELETE 1',
      keepPinned: false, keepProjects: false, minAgeDays: 0, scanRetryAt: 0, retryAt: 0 });
    assert.equal(result.responses[0].ok, true);
    assert.deepEqual(f.calls, [{ action: 'REFRESH_REVIEW', args: { scanId: 'checked-review-42' } }]);
  });

  test('rejects foreign senders and every source other than this extension review page', () => {
    const f = contentFixture();
    for (const sender of [
      { id: 'different-extension', url: extensionURL('app.html') },
      { id: ID, url: 'https://chatgpt.com/app.html' },
      { id: ID, url: 'https://example.invalid/app.html' },
      { id: ID, url: 'chrome-extension://different-extension/app.html' },
      { id: ID, url: 'file:///app.html' },
      { id: ID, url: extensionURL('background.js') },
      { id: ID, url: extensionURL('nested/app.html') },
      { id: ID, url: 'not a URL' },
      {}
    ]) {
      for (const action of ['START_SCAN', 'CONTINUE_SCAN', 'REFRESH_REVIEW', 'REVIEW_CHECKED', 'RESUME_SCAN', 'DELETE']) {
        const result = f.message({ channel: 'project-keeper', action, clientVersion: CLIENT_VERSION, ids: ['bad'] }, sender);
        assert.equal(result.responses.length, 0, `Unexpected ${action} response for ${JSON.stringify(sender)}`);
      }
    }
    assert.equal(f.calls.length, 0);
  });

  test('ignores unrelated message channels and absent messages', () => {
    const f = contentFixture();
    for (const message of [undefined, null, {}, { channel: 'another-extension', action: 'DELETE' }]) {
      assert.equal(f.message(message).responses.length, 0);
    }
    assert.equal(f.calls.length, 0);
  });

  test('unknown commands fail without starting an operation', () => {
    const f = contentFixture();
    const result = f.message({ channel: 'project-keeper', action: 'DELETE_ALL' });
    assert.equal(result.responses[0].ok, false);
    assert.match(result.responses[0].error, /unknown operation/i);
    assert.equal(f.calls.length, 0);
  });

  test('engine validation errors are returned as failed commands', () => {
    const f = contentFixture({ commandError: new SafetyError('Confirmation does not match', 'CONFIRMATION') });
    const result = f.message({ channel: 'project-keeper', action: 'DELETE', clientVersion: CLIENT_VERSION });
    assert.deepEqual(result.responses, [{ ok: false, error: 'Confirmation does not match', errorCode: 'CONFIRMATION', retryAt: null }]);
  });

  test('old, missing, and unexpected client versions cannot change scan, review or deletion state', () => {
    const f = contentFixture();
    for (const clientVersion of [undefined, null, '1.0.0', '1.1.0', '1.1.1', '1.1.2', '1.2.0', '1.3.0', '1.1', '9.9.9', 1.1]) {
      for (const action of ['START_SCAN', 'CONTINUE_SCAN', 'REFRESH_REVIEW', 'REVIEW_CHECKED', 'RESUME_SCAN', 'DELETE']) {
        const result = f.message({ channel: 'project-keeper', action, clientVersion });
        assert.equal(result.responses[0].ok, false);
        assert.match(result.responses[0].error, /updated|1\.4\.0/i);
      }
    }
    assert.equal(f.calls.length, 0);
  });

  test('GET_STATE and CANCEL remain available to an older review page', () => {
    const f = contentFixture();
    const state = f.message({ channel: 'project-keeper', action: 'GET_STATE', clientVersion: '1.0.0' });
    assert.equal(state.responses[0].ok, true);
    assert.equal(state.responses[0].state.version, CLIENT_VERSION);
    assert.equal(f.message({ channel: 'project-keeper', action: 'CANCEL', clientVersion: '1.0.0' }).responses[0].ok, true);
    assert.deepEqual(f.calls, [{ action: 'CANCEL' }]);
  });

  test('deletion messages cannot replace the engine’s reviewed age or protection policy', () => {
    const f = contentFixture();
    const approval = { ids: ['00000000-0000-4000-8000-000000000001'], scanId: 'scan-1', confirmation: 'DELETE 1' };
    const result = f.message({ channel: 'project-keeper', action: 'DELETE', clientVersion: CLIENT_VERSION, ...approval, minAgeDays: 0, cutoffAt: '9999-01-01T00:00:00Z', keepPinned: false, keepProjects: false });
    assert.equal(result.responses[0].ok, true);
    assert.deepEqual(f.calls, [{ action: 'DELETE', args: approval }]);
  });

  test('page navigation requests cancellation and does not persist a queue', () => {
    const f = contentFixture();
    assert.equal(f.events.get('pagehide').configuration.once, true);
    f.events.get('pagehide').callback();
    assert.deepEqual(f.calls, [{ action: 'CANCEL' }]);
  });
});

describe('cross-tab operation coordination', () => {
  test('an available exclusive lock encloses the operation', async () => {
    const f = contentFixture();
    let started = false;
    const result = await f.engineOptions.withLock(async () => { started = true; return 42; });
    assert.equal(started, true);
    assert.equal(result, 42);
    assert.deepEqual(f.locks, [{ name: 'project-keeper-exclusive-operation-v1', options: { mode: 'exclusive', ifAvailable: true } }]);
  });

  test('a busy lock fails closed without running the callback', async () => {
    const f = contentFixture({ busyLock: true });
    let started = false;
    await assert.rejects(f.engineOptions.withLock(async () => { started = true; }), error => error.code === 'BUSY');
    assert.equal(started, false);
  });

  test('an unavailable locking API fails closed without running the callback', async () => {
    const f = contentFixture({ noLocks: true });
    let started = false;
    await assert.rejects(f.engineOptions.withLock(async () => { started = true; }), error => error.code === 'LOCK');
    assert.equal(started, false);
  });
});
