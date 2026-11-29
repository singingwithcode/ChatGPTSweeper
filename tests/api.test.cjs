'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { ChatGPTApi, ApiError } = require('../lib/api.js');
const { SafetyError } = require('../lib/safety.js');
const { KeeperEngine } = require('../lib/engine.js');
const { TrafficGate, createChromeTrafficClient, POLICY } = require('../lib/traffic.js');

const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';
const C = '00000000-0000-4000-8000-000000000003';
const FIXED_NOW = 1800000000000;
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const row = (id = A, extra = {}) => ({ id, title: 'Example chat', gizmo_id: null, conversation_template_id: null, pinned_time: null, is_starred: false, update_time: '2020-01-01T00:00:00.000Z', ...extra });
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

async function setup(handler = () => { throw new Error('Unexpected mock request'); }, options = {}) {
  const calls = [];
  const trafficCalls = [];
  const recordedLimits = [];
  let cookie = '_account=personal';
  let origin = 'https://chatgpt.com';
  let userId = 'test-user';
  let token = 'test-token';
  const api = new ChatGPTApi({
    traffic: options.traffic || {
      beforeRequest: async ({ signal } = {}) => {
        trafficCalls.push({ signal });
        if (signal?.aborted) throw Object.assign(new Error('Canceled'), { name: 'AbortError' });
      },
      recordRateLimit: async retryAt => { recordedLimits.push(retryAt); return { retryAt }; },
      status: async () => ({ allowed: true, reason: null, retryAt: 0, cooldownUntil: 0, nextRequestAt: 0 })
    },
    ...(options.now ? { now: options.now } : {}),
    getCookie: () => cookie,
    getOrigin: () => origin,
    delay: async (_ms, signal) => {
      if (signal?.aborted) throw Object.assign(new Error('Canceled'), { name: 'AbortError' });
    },
    timeout: options.timeout || 1000,
    fetchImpl: async (url, options) => {
      const request = { url: new URL(url), options };
      calls.push(request);
      if (request.url.pathname === '/api/auth/session') return json({ accessToken: token, user: { id: userId, email: 'test@example.invalid' } });
      if (request.url.pathname === '/backend-api/accounts/check/v4-2023-04-27') return json({ accounts: { personal: { account: { account_id: 'account-personal', structure: 'personal', is_deactivated: false } } } });
      return handler(request);
    }
  });
  await api.connect();
  calls.length = 0;
  trafficCalls.length = 0;
  return { api, calls, trafficCalls, recordedLimits, setCookie: value => { cookie = value; }, setOrigin: value => { origin = value; }, setUser: value => { userId = value; }, setToken: value => { token = value; } };
}

describe('API route and identity boundaries', () => {
  test('only selected per-chat PATCH with the deletion payload is allowed', async () => {
    const { api, calls } = await setup(() => json({ success: true }));
    await api.deleteConversation(A);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.href, `https://chatgpt.com/backend-api/conversation/${A}`);
    assert.equal(calls[0].options.method, 'PATCH');
    assert.equal(calls[0].options.body, '{"is_visible":false}');
    assert.equal(calls[0].options.headers['ChatGPT-Account-ID'], 'account-personal');
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(calls[0].options.credentials, 'same-origin');
  });

  test('never exposes a bulk deletion or cross-origin request path', async () => {
    const { api, calls } = await setup();
    for (const [path, options] of [
      ['/backend-api/conversations', { method: 'PATCH', body: { is_visible: false } }],
      [`/backend-api/conversation/${A}`, { method: 'DELETE' }],
      [`/backend-api/conversation/${A}`, { method: 'PATCH', body: { is_visible: false, all: true } }],
      ['https://example.invalid/collect', {}],
      ['/backend-api/files', {}]
    ]) await assert.rejects(api.request(path, options), error => error.code === 'SAFETY');
    assert.equal(calls.length, 0);
  });

  test('malformed IDs never reach the network', async () => {
    const { api, calls } = await setup();
    await assert.rejects(api.deleteConversation('../conversations'), SafetyError);
    await assert.rejects(api.getConversation('not-an-id'), SafetyError);
    assert.equal(calls.length, 0);
  });

  test('workspace or origin changes prevent subsequent requests', async () => {
    const fixture = await setup();
    fixture.setCookie('_account=different');
    await assert.rejects(fixture.api.deleteConversation(A), error => error.code === 'ACCOUNT');
    fixture.setCookie('_account=personal');
    fixture.setOrigin('https://example.invalid');
    await assert.rejects(fixture.api.deleteConversation(A), ApiError);
    assert.equal(fixture.calls.length, 0);
  });

  test('a changed signed-in user invalidates the identity check', async () => {
    const fixture = await setup();
    fixture.setUser('another-user');
    await assert.rejects(fixture.api.checkIdentity(), error => error.code === 'ACCOUNT');
    assert.equal(fixture.calls.some(call => call.options.method === 'PATCH'), false);
  });

  test('session refresh updates the in-memory token for the same user', async () => {
    const fixture = await setup(() => json({ success: true }));
    fixture.setToken('refreshed-test-token');
    await fixture.api.checkIdentity();
    await fixture.api.deleteConversation(A);
    assert.equal(fixture.calls.at(-1).options.headers.Authorization, 'Bearer refreshed-test-token');
    assert.equal(Object.hasOwn(fixture.api.publicAccount(), 'token'), false);
  });

  test('getConversation returns metadata without a message mapping or token', async () => {
    const { api } = await setup(() => json({ ...row(), mapping: { secret: 'chat text' }, accessToken: 'secret' }));
    const detail = await api.getConversation(A);
    assert.equal(detail.id, A);
    assert.equal(detail.mapping, undefined);
    assert.equal(detail.accessToken, undefined);
  });
});

describe('history pagination treats totals as advisory and requires an empty terminal page', () => {
  test('fetches another page after a short page with unknown total', async () => {
    let count = 0;
    const { api, calls } = await setup(() => json(count++ === 0 ? { items: [row()], total: null } : { items: [], total: null }));
    const rows = await api.listConversations();
    assert.equal(rows.length, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url.searchParams.get('offset'), '1');
  });

  test('a repeated page cannot loop indefinitely', async () => {
    const { api, calls } = await setup(() => json({ items: [row()], total: 2 }));
    api.maxPages = 6;
    await assert.rejects(api.listConversations(), error => error.code === 'INCOMPLETE');
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(call => call.url.searchParams.get('offset')), ['0', '1', '2']);
  });

  test('one duplicate-only page followed by an empty terminal page completes', async () => {
    const pages = [{ items: [row(A)], total: 20 }, { items: [row(A)], total: null }, { items: [], total: 20 }];
    let page = 0;
    const { api, calls } = await setup(() => json(pages[page++]));
    assert.deepEqual((await api.listConversations()).map(record => record.id), [A]);
    assert.deepEqual(calls.map(call => call.url.searchParams.get('offset')), ['0', '1', '2']);
  });

  test('a page with a new ID resets the consecutive no-progress guard', async () => {
    const pages = [{ items: [row(A)] }, { items: [row(A)] }, { items: [row(B)] }, { items: [row(B)] }, { items: [] }];
    let page = 0;
    const { api, calls } = await setup(() => json(pages[page++]));
    assert.deepEqual((await api.listConversations()).map(record => record.id), [A, B]);
    assert.equal(calls.length, 5);
  });

  for (const [label, totals] of [
    ['numeric then null', [700, null, null]],
    ['increasing totals', [1, 900, 901]],
    ['decreasing totals', [900, 2, 0]],
    ['missing totals', [undefined, 12, undefined]]
  ]) {
    test(`completes despite ${label}`, async () => {
      const pages = [{ items: [row(A)], total: totals[0] }, { items: [row(B)], total: totals[1] }, { items: [], total: totals[2] }];
      let page = 0;
      const { api, calls } = await setup(() => json(pages[page++]));
      const rows = await api.listConversations();
      assert.deepEqual(rows.map(record => record.id), [A, B]);
      assert.deepEqual(calls.map(call => call.url.searchParams.get('offset')), ['0', '1', '2']);
    });
  }

  test('an underestimated or zero total never stops a nonempty history page', async () => {
    const pages = [{ items: [row(A)], total: 0 }, { items: [row(B)], total: 1 }, { items: [], total: 1 }];
    let page = 0;
    const { api, calls } = await setup(() => json(pages[page++]));
    assert.deepEqual((await api.listConversations()).map(record => record.id), [A, B]);
    assert.equal(calls.length, 3);
  });

  test('an empty terminal page succeeds even when the server still reports a large total', async () => {
    let page = 0;
    const { api, calls } = await setup(() => json(page++ === 0 ? { items: [row(A)], total: 9000 } : { items: [], total: 9000 }));
    assert.deepEqual((await api.listConversations()).map(record => record.id), [A]);
    assert.equal(calls.length, 2);
  });

  test('overlapping pages deduplicate unchanged metadata and advance offsets by raw item counts', async () => {
    const pages = [{ items: [row(A), row(B)], total: 2 }, { items: [row(B), row(C)], total: null }, { items: [], total: 3 }];
    let page = 0;
    const { api, calls } = await setup(() => json(pages[page++]));
    const rows = await api.listConversations();
    assert.deepEqual(rows.map(record => record.id), [A, B, C]);
    assert.deepEqual(calls.map(call => call.url.searchParams.get('offset')), ['0', '2', '4']);
    assert.equal(rows.find(record => record.id === B)._historyConflict === true, false);
  });

  test('conflicting duplicate metadata is remembered without weakening the original candidate', async () => {
    const pages = [{ items: [row(A)], total: 50 }, { items: [row(A, { is_starred: true }), row(B)], total: null }, { items: [], total: 2 }];
    let page = 0;
    const { api } = await setup(() => json(pages[page++]));
    const rows = await api.listConversations();
    assert.equal(rows.length, 2);
    assert.equal(rows.find(record => record.id === A)._historyConflict, true);
  });

  test('malformed conversation records are still rejected when totals are advisory', async () => {
    for (const item of [null, {}, { id: '../conversations' }, { id: 7 }]) {
      const { api, calls } = await setup(() => json({ items: [item], total: null }));
      await assert.rejects(api.listConversations(), SafetyError);
      assert.equal(calls.length, 1);
    }
  });

  test('a wrong server offset is still rejected when totals are advisory', async () => {
    const { api, calls } = await setup(() => json({ items: [row(A)], offset: 100, total: null }));
    await assert.rejects(api.listConversations(), error => error.code === 'INCOMPLETE');
    assert.equal(calls.length, 1);
  });

  test('stops if archived filtering was ignored', async () => {
    const { api } = await setup(() => json({ items: [row(A, { is_archived: false })], total: 1 }));
    await assert.rejects(api.listConversations({ archived: true }), error => error.code === 'SCHEMA');
  });

  test('cursor loops are detected', async () => {
    const { api } = await setup(() => json({ items: [row()], cursor: 'again' }));
    await assert.rejects(api.cursorPages('/backend-api/gizmos/g-p-project/conversations?limit=50', 0), error => error.code === 'INCOMPLETE');
  });

  test('Project index includes all returned Projects without owned-only filtering', async () => {
    const { api, calls } = await setup(({ url }) => {
      if (url.pathname.endsWith('/sidebar')) return json({ items: [{ gizmo: { gizmo: { id: 'g-p-shared', display: { name: 'Shared Project' } } } }], cursor: null });
      return json({ items: [row(A, { gizmo_id: 'g-p-shared' })], cursor: null });
    });
    const index = await api.listProjectConversations();
    assert.equal(index.ids.has(A), true);
    assert.equal(index.records[0].projectName, 'Shared Project');
    assert.equal(calls.some(call => call.url.searchParams.has('owned_only')), false);
  });

  test('a missing Project cursor makes the index unusable', async () => {
    const { api } = await setup(() => json({ items: [] }));
    await assert.rejects(api.listProjectConversations(), error => error.code === 'SCHEMA');
  });
});

describe('history conflict markers cannot authorize deletion', () => {
  for (const [label, changed] of [
    ['pin status', { is_starred: true }],
    ['last activity', { update_time: '2026-11-27T00:00:00Z' }],
    ['Project membership', { gizmo_id: 'g-p-project' }],
    ['unknown pin policy', { pin_state_v2: 'unrecognized' }]
  ]) {
    test(`disagreement about ${label} keeps the chat even if fresh details look ordinary`, async () => {
      const pages = [{ items: [row(A)], total: 300 }, { items: [row(A, changed), row(B)], total: null }, { items: [], total: 0 }];
      let historyPage = 0;
      const { api, calls } = await setup(({ url, options }) => {
        if (url.pathname === '/backend-api/gizmos/snorlax/sidebar') return json({ items: [], cursor: null });
        if (url.pathname === '/backend-api/conversations') return json(pages[historyPage++]);
        if (options.method === 'PATCH') return json({ success: true });
        if (url.pathname === `/backend-api/conversation/${A}`) return json(row(A));
        if (url.pathname === `/backend-api/conversation/${B}`) return json(row(B));
        throw new Error(`Unexpected mock route ${url.pathname}`);
      });
      const engine = new KeeperEngine({ api, now: () => Date.parse('2026-11-28T00:00:00Z'), randomId: () => 'conflict-scan', delay: async () => {}, withLock: async callback => callback() });
      engine.startScan({ includeArchived: false, minAgeDays: 30 });
      await engine.job;
      assert.equal(engine.state.phase, 'ready', engine.state.error || 'Expected complete scan');
      const conflicted = engine.state.records.find(record => record.id === A);
      assert.notEqual(conflicted.classification, 'eligible');
      assert.equal(engine.state.records.find(record => record.id === B).classification, 'eligible');
      assert.throws(() => engine.startDelete({ ids: [A], scanId: engine.state.scanId }), error => error.code === 'SELECTION');
      engine.startDelete({ ids: [B], scanId: engine.state.scanId });
      await engine.job;
      assert.equal(engine.state.phase, 'done');
      assert.deepEqual(calls.filter(call => call.options.method === 'PATCH').map(call => call.url.pathname), [`/backend-api/conversation/${B}`]);
    });
  }
});

describe('mutation failures cannot silently retry or report success', () => {
  test('accepts an explicitly successful empty 204 response', async () => {
    const { api } = await setup(() => new Response(null, { status: 204 }));
    assert.equal(await api.deleteConversation(A), true);
  });

  test('requires affirmative mutation success', async () => {
    for (const body of [{}, { success: false }, { is_visible: true }]) {
      const { api, calls } = await setup(() => json(body));
      await assert.rejects(api.deleteConversation(A), error => error.code === 'MUTATION_UNKNOWN');
      assert.equal(calls.length, 1);
    }
  });

  test('an interrupted mutation is uncertain and is never retried', async () => {
    const { api, calls } = await setup(() => { throw new TypeError('Network interrupted after submission'); });
    await assert.rejects(api.deleteConversation(A), error => error.code === 'MUTATION_UNKNOWN');
    assert.equal(calls.length, 1);
  });

  test('rate limits and authentication failures stop with one request', async () => {
    for (const [status, code] of [[429, 'RATE_LIMIT'], [401, 'AUTH'], [403, 'AUTH']]) {
      const { api, calls } = await setup(() => json({ error: 'private body is not surfaced' }, status));
      await assert.rejects(api.deleteConversation(A), error => error.code === code && !error.message.includes('private body'));
      assert.equal(calls.length, 1);
    }
  });

  test('non-JSON mutation responses are uncertain', async () => {
    const { api, calls } = await setup(() => new Response('<html>challenge</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    await assert.rejects(api.deleteConversation(A), error => error.code === 'MUTATION_UNKNOWN');
    assert.equal(calls.length, 1);
  });

  test('an already-canceled signal prevents any mutation request', async () => {
    const { api, calls } = await setup();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(api.deleteConversation(A, { signal: controller.signal }), error => error.name === 'AbortError');
    assert.equal(calls.length, 0);
  });
});

describe('every website request passes the shared traffic guard', () => {
  test('slow reservation storage cannot collapse the spacing between actual fetch starts', async () => {
    let now = FIXED_NOW;
    let saved;
    let writes = 0;
    const starts = [];
    const delay = async (ms, signal) => {
      if (signal?.aborted) throw Object.assign(new Error('Canceled'), { name: 'AbortError' });
      now += ms;
    };
    const gate = new TrafficGate({
      now: () => now,
      read: async () => saved === undefined ? undefined : structuredClone(saved),
      write: async value => { now += ++writes === 1 ? 1500 : 10; saved = structuredClone(value); }
    });
    const traffic = createChromeTrafficClient({ runtime: { sendMessage: async message => {
      if (message.action === 'RESERVE_REQUEST') return { ok: true, state: await gate.reserve() };
      if (message.action === 'RATE_LIMIT') return { ok: true, state: await gate.recordRateLimit(message.retryAt) };
      if (message.action === 'GET_TRAFFIC_STATE') return { ok: true, state: await gate.status() };
      assert.fail('Unexpected traffic message');
    } } }, { now: () => now, delay });
    const api = new ChatGPTApi({ traffic, now: () => now, delay,
      getOrigin: () => 'https://chatgpt.com', getCookie: () => '_account=personal',
      fetchImpl: async input => {
        starts.push(now);
        const path = new URL(input).pathname;
        if (path === '/api/auth/session') return json({ accessToken: 'mock-token', user: { id: 'test-user' } });
        if (path === '/backend-api/accounts/check/v4-2023-04-27') return json({ accounts: { personal: { account: { account_id: 'account-personal', structure: 'personal', is_deactivated: false } } } });
        assert.equal(path, `/backend-api/conversation/${A}`);
        return json(row(A));
      }
    });
    await api.connect();
    await api.getConversation(A);
    assert.equal(starts.length, 3);
    assert.equal(starts[0], FIXED_NOW + 1500);
    for (let index = 1; index < starts.length; index++) assert.ok(starts[index] - starts[index - 1] >= 1000);
    assert.ok(starts.at(-1) - starts[0] < 2500, 'finishing the actual-start gap must not restore the former long delays');
  });

  test('canceling the API-local pacing wait prevents reservation, submission callback, and PATCH', async () => {
    const f = await setup(() => json({ success: true }), { now: () => FIXED_NOW });
    const entered = deferred();
    const controller = new AbortController();
    let submissions = 0;
    f.api.pause = async (ms, signal) => {
      assert.equal(ms, 1000);
      entered.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('Canceled'), { name: 'AbortError' })), { once: true });
      });
    };
    const request = f.api.deleteConversation(A, { signal: controller.signal, beforeSubmit: () => { submissions++; } });
    await entered.promise;
    controller.abort();
    await assert.rejects(request, error => error.name === 'AbortError' && error.requestSent === false);
    assert.equal(f.trafficCalls.length, 0);
    assert.equal(f.calls.length, 0);
    assert.equal(submissions, 0);
  });

  test('identity reads, metadata reads and individual mutations are all guarded', async () => {
    const f = await setup(({ options }) => json(options.method === 'PATCH' ? { success: true } : row(A)));
    await f.api.checkIdentity();
    await f.api.getConversation(A);
    await f.api.deleteConversation(A);
    assert.equal(f.calls.length, 3);
    assert.equal(f.trafficCalls.length, 3);
  });

  test('a rejected reservation prevents all network activity', async () => {
    const f = await setup();
    f.api.traffic = {
      beforeRequest: async () => { throw new Error('Request guard unavailable'); },
      recordRateLimit: async retryAt => ({ retryAt }),
      status: async () => ({ allowed: false, reason: 'cooldown', retryAt: FIXED_NOW + 15000 })
    };
    await assert.rejects(f.api.getConversation(A));
    assert.equal(f.calls.length, 0);
  });

  test('a workspace switch while waiting for a reservation stops before fetch', async () => {
    const f = await setup();
    const entered = deferred();
    const release = deferred();
    f.api.traffic = {
      beforeRequest: async () => { entered.resolve(); await release.promise; },
      recordRateLimit: async retryAt => ({ retryAt }),
      status: async () => ({ allowed: true })
    };
    const request = f.api.getConversation(A);
    await entered.promise;
    f.setCookie('_account=another-workspace');
    release.resolve();
    await assert.rejects(request, error => error.code === 'ACCOUNT');
    assert.equal(f.calls.length, 0);
  });

  test('cancellation while waiting cannot fetch after the reservation resolves', async () => {
    const f = await setup();
    const entered = deferred();
    const release = deferred();
    f.api.traffic = {
      beforeRequest: async () => { entered.resolve(); await release.promise; },
      recordRateLimit: async retryAt => ({ retryAt }),
      status: async () => ({ allowed: true })
    };
    const controller = new AbortController();
    const request = f.api.getConversation(A, { signal: controller.signal });
    await entered.promise;
    controller.abort();
    release.resolve();
    await assert.rejects(request, error => error.name === 'AbortError');
    assert.equal(f.calls.length, 0);
  });

  test('time spent waiting for the guard does not use the network timeout', async () => {
    const f = await setup(({ options }) => {
      if (options.signal.aborted) throw Object.assign(new Error('Request already timed out'), { name: 'AbortError' });
      return json(row(A));
    }, { timeout: 5 });
    f.api.traffic = {
      beforeRequest: async () => { await new Promise(resolve => setTimeout(resolve, 25)); },
      recordRateLimit: async retryAt => ({ retryAt }),
      status: async () => ({ allowed: true })
    };
    assert.equal((await f.api.getConversation(A)).id, A);
    assert.equal(f.calls.length, 1);
  });

  test('the PATCH submission callback runs once only after pacing and immediately before fetch', async () => {
    const timeline = [];
    const entered = deferred();
    const release = deferred();
    const f = await setup(() => { timeline.push('fetch'); return json({ success: true }); });
    f.api.traffic.beforeRequest = async () => { timeline.push('waiting'); entered.resolve(); await release.promise; timeline.push('reserved'); };
    const request = f.api.deleteConversation(A, { beforeSubmit: () => { timeline.push('beforeSubmit'); } });
    await entered.promise;
    assert.deepEqual(timeline, ['waiting']);
    assert.equal(f.calls.length, 0);
    release.resolve();
    assert.equal(await request, true);
    assert.deepEqual(timeline, ['waiting', 'reserved', 'beforeSubmit', 'fetch']);
    assert.equal(f.calls.length, 1);
  });

  test('a denied PATCH reservation never invokes beforeSubmit or marks a request sent', async () => {
    const f = await setup();
    let submissions = 0;
    f.api.traffic.beforeRequest = async () => { throw Object.assign(new Error('A saved server cooldown is active'), { code: 'RATE_LIMIT', retryAt: FIXED_NOW + 15000 }); };
    await assert.rejects(f.api.deleteConversation(A, { beforeSubmit: () => { submissions++; } }), error => error.code === 'RATE_LIMIT' && error.requestSent === false);
    assert.equal(submissions, 0);
    assert.equal(f.calls.length, 0);
  });

  test('canceling a paced PATCH prevents beforeSubmit and the eventual fetch', async () => {
    const f = await setup();
    const entered = deferred();
    const release = deferred();
    const controller = new AbortController();
    let submissions = 0;
    f.api.traffic.beforeRequest = async () => { entered.resolve(); await release.promise; };
    const request = f.api.deleteConversation(A, { signal: controller.signal, beforeSubmit: () => { submissions++; } });
    await entered.promise;
    controller.abort();
    release.resolve();
    await assert.rejects(request, error => error.name === 'AbortError' && error.requestSent === false);
    assert.equal(submissions, 0);
    assert.equal(f.calls.length, 0);
  });

  test('a workspace switch during PATCH pacing prevents beforeSubmit and submission', async () => {
    const f = await setup();
    const entered = deferred();
    const release = deferred();
    let submissions = 0;
    f.api.traffic.beforeRequest = async () => { entered.resolve(); await release.promise; };
    const request = f.api.deleteConversation(A, { beforeSubmit: () => { submissions++; } });
    await entered.promise;
    f.setCookie('_account=another-workspace');
    release.resolve();
    await assert.rejects(request, error => error.code === 'ACCOUNT' && error.requestSent === false);
    assert.equal(submissions, 0);
    assert.equal(f.calls.length, 0);
  });
});

describe('rate limiting pauses reads and never automatically retries a deletion', () => {
  test('a short Retry-After is recorded exactly without extending it to one hour', async () => {
    const f = await setup(() => {
      const response = json({ error: 'limited' }, 429);
      response.headers.set('Retry-After', '15');
      return response;
    }, { now: () => FIXED_NOW });
    await assert.rejects(f.api.getConversation(A), error => error.code === 'RATE_LIMIT');
    assert.deepEqual(f.recordedLimits, [FIXED_NOW + 15000]);
    assert.equal(f.calls.length, 1);
  });

  test('Retry-After HTTP dates are honored', async () => {
    const retryAt = FIXED_NOW + 45000;
    const f = await setup(() => {
      const response = json({ error: 'limited' }, 429);
      response.headers.set('Retry-After', new Date(retryAt).toUTCString());
      return response;
    }, { now: () => FIXED_NOW });
    await assert.rejects(f.api.getConversation(A), error => error.code === 'RATE_LIMIT');
    assert.deepEqual(f.recordedLimits, [retryAt]);
    assert.equal(f.calls.length, 1);
  });

  test('missing, invalid, or elapsed Retry-After values use a sixty-second fallback', async () => {
    for (const header of [undefined, 'not-a-deadline', '-5', '0', new Date(FIXED_NOW - 1000).toUTCString()]) {
      const f = await setup(() => {
        const response = json({ error: 'limited' }, 429);
        if (header !== undefined) response.headers.set('Retry-After', header);
        return response;
      }, { now: () => FIXED_NOW });
      await assert.rejects(f.api.getConversation(A), error => error.code === 'RATE_LIMIT' && error.retryAt === FIXED_NOW + 60000);
      assert.deepEqual(f.recordedLimits, [FIXED_NOW + 60000]);
      assert.equal(f.calls.length, 1);
    }
  });

  test('a GET retry waits for the explicit pause callback and obtains another reservation', async () => {
    let attempts = 0;
    let now = FIXED_NOW;
    let retryAt;
    const f = await setup(() => json(++attempts === 1 ? { error: 'limited' } : row(A), attempts === 1 ? 429 : 200), { now: () => now });
    const paused = deferred();
    const resume = deferred();
    f.api.onScanPause = async error => { assert.equal(error.code, 'RATE_LIMIT'); retryAt = error.retryAt; paused.resolve(); await resume.promise; };
    const request = f.api.getConversation(A);
    await paused.promise;
    assert.equal(f.calls.length, 1);
    assert.equal(f.trafficCalls.length, 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.length, 1);
    now = retryAt;
    resume.resolve();
    assert.equal((await request).id, A);
    assert.equal(f.calls.length, 2);
    assert.equal(f.trafficCalls.length, 2);
  });

  test('canceling a paused GET prevents retry', async () => {
    const f = await setup(() => json({ error: 'limited' }, 429));
    const paused = deferred();
    const resume = deferred();
    const controller = new AbortController();
    f.api.onScanPause = async () => { paused.resolve(); await resume.promise; };
    const request = f.api.getConversation(A, { signal: controller.signal });
    await paused.promise;
    controller.abort();
    resume.resolve();
    await assert.rejects(request, error => error.name === 'AbortError');
    assert.equal(f.calls.length, 1);
  });

  test('a PATCH receiving 429 never invokes scan resume or retries', async () => {
    const f = await setup(() => json({ error: 'limited' }, 429));
    let pauses = 0;
    f.api.onScanPause = async () => { pauses++; };
    await assert.rejects(f.api.deleteConversation(A), error => error.code === 'RATE_LIMIT');
    assert.equal(pauses, 0);
    assert.equal(f.calls.length, 1);
    assert.equal(f.recordedLimits.length, 1);
  });

  test('failure to persist a 429 cooldown stops without retry', async () => {
    const f = await setup(() => json({ error: 'limited' }, 429));
    f.api.traffic.recordRateLimit = async () => { throw new Error('Persistent storage unavailable'); };
    let pauses = 0;
    f.api.onScanPause = async () => { pauses++; };
    await assert.rejects(f.api.getConversation(A));
    assert.equal(pauses, 0);
    assert.equal(f.calls.length, 1);
  });

  test('another request during a saved cooldown fails before a new reservation or fetch', async () => {
    const f = await setup(() => json({ error: 'limited' }, 429), { now: () => FIXED_NOW });
    await assert.rejects(f.api.getConversation(A), error => error.code === 'RATE_LIMIT');
    await assert.rejects(f.api.getConversation(B), error => error.code === 'RATE_LIMIT');
    assert.equal(f.calls.length, 1);
    assert.equal(f.trafficCalls.length, 1);
    assert.equal(f.recordedLimits.length, 1);
  });

  test('a 429 cooldown is persisted even if the workspace changes while the response arrives', async () => {
    let f;
    f = await setup(() => {
      f.setCookie('_account=another-workspace');
      return json({ error: 'limited' }, 429);
    }, { now: () => FIXED_NOW });
    await assert.rejects(f.api.getConversation(A));
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.recordedLimits, [FIXED_NOW + 60000]);
  });

  test('an API instance without a traffic guard cannot fetch even its login session', async () => {
    let fetches = 0;
    const api = new ChatGPTApi({ getOrigin: () => 'https://chatgpt.com', getCookie: () => '', fetchImpl: async () => { fetches++; return json({}); } });
    await assert.rejects(api.connect(), error => error.code === 'TRAFFIC_GUARD');
    assert.equal(fetches, 0);
  });
});

describe('unrestricted selection with the real request gate and a mocked website', () => {
  async function workflow({ rateLimitAt = null, retryAfter = '15', rateLimitPatch = null } = {}) {
    let now = FIXED_NOW;
    let saved;
    let sequence = 0;
    let limitInjected = false;
    let patchAttempts = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const calls = [];
    const scanPause = deferred();
    const gate = new TrafficGate({
      read: async () => saved === undefined ? undefined : structuredClone(saved),
      write: async value => { saved = structuredClone(value); },
      now: () => now
    });
    const delay = async (ms, signal) => {
      if (signal?.aborted) throw Object.assign(new Error('Canceled'), { name: 'AbortError' });
      now += ms;
    };
    const traffic = createChromeTrafficClient({ runtime: { sendMessage: async message => {
      assert.equal(message.channel, 'project-keeper-traffic');
      let state;
      if (message.action === 'RESERVE_REQUEST') state = await gate.reserve();
      else if (message.action === 'GET_TRAFFIC_STATE') state = await gate.status();
      else if (message.action === 'RATE_LIMIT') state = await gate.recordRateLimit(message.retryAt);
      else assert.fail('Unexpected traffic message');
      return { ok: true, state };
    } } }, { now: () => now, delay });
    const rows = Array.from({ length: 169 }, (_, index) => row(`00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`));
    const pinnedId = rows.at(-2).id;
    const projectId = rows.at(-1).id;
    rows.at(-2).is_starred = true;
    const byId = new Map(rows.map(record => [record.id, record]));
    const details = new Map(rows.map(record => [record.id, structuredClone(record)]));
    const limitedResponse = () => {
      const response = json({ error: 'Synthetic server request limit' }, 429);
      if (retryAfter !== null) response.headers.set('Retry-After', retryAfter);
      return response;
    };
    const api = new ChatGPTApi({
      traffic, now: () => now, delay, getCookie: () => '_account=personal', getOrigin: () => 'https://chatgpt.com',
      fetchImpl: async (input, options) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await Promise.resolve();
          const url = new URL(input);
          assert.equal(url.origin, 'https://chatgpt.com');
          assert.equal(options.signal.aborted, false);
          assert.equal(saved.lastRequestAt, now, 'every mocked website attempt requires a saved pacing reservation');
          if (calls.length) assert.ok(now - calls.at(-1).time >= 1000, 'website attempts remain paced by at least one second');
          calls.push({ url, options, time: now });
          if (url.pathname === '/api/auth/session') {
            const sessionReads = calls.filter(call => call.url.pathname === url.pathname).length;
            if (rateLimitAt === 'final-identity' && sessionReads === 2 && !limitInjected) {
              limitInjected = true;
              return limitedResponse();
            }
            return json({ accessToken: 'mock-session-token', user: { id: 'test-user', email: 'test@example.invalid' } });
          }
          if (url.pathname === '/backend-api/accounts/check/v4-2023-04-27') return json({ accounts: { personal: { account: { account_id: 'account-personal', structure: 'personal', is_deactivated: false } } } });
          if (url.pathname === '/backend-api/gizmos/snorlax/sidebar') return json({ items: [{ gizmo: { gizmo: { id: 'g-p-synthetic', display: { name: 'Synthetic Project' } } } }], cursor: null });
          if (url.pathname === '/backend-api/gizmos/g-p-synthetic/conversations') return json({ items: [byId.get(projectId)], cursor: null });
          if (url.pathname === '/backend-api/conversations') {
            const offset = Number(url.searchParams.get('offset'));
            if (!limitInjected && ((rateLimitAt === 'history-terminal' && offset === rows.length) || (rateLimitAt === 'history-start' && offset === 0))) {
              limitInjected = true;
              return limitedResponse();
            }
            return json({ items: rows.slice(offset, offset + 100), offset, total: rows.length });
          }
          const match = /^\/backend-api\/conversation\/([0-9a-f-]+)$/.exec(url.pathname);
          assert.ok(match && byId.has(match[1]), 'every website response comes from an explicit synthetic fixture');
          if (options.method === 'PATCH') {
            assert.notEqual(match[1], pinnedId);
            assert.notEqual(match[1], projectId);
            assert.deepEqual(JSON.parse(options.body), { is_visible: false });
            if (++patchAttempts === rateLimitPatch) return limitedResponse();
            return json({ success: true });
          }
          return json(details.get(match[1]));
        } finally { inFlight--; }
      }
    });
    const engine = new KeeperEngine({ api, now: () => now, delay, randomId: () => `review-${++sequence}`, withLock: async callback => callback() });
    const handlePause = api.onScanPause;
    api.onScanPause = (error, signal) => {
      const paused = handlePause(error, signal);
      scanPause.resolve(error);
      return paused;
    };
    return { api, engine, gate, calls, rows, pinnedId, projectId, now: () => now, setTime: value => { now = value; },
      pause: scanPause.promise, maxInFlight: () => maxInFlight, setDetail: (id, value) => details.set(id, value),
      eligible: () => engine.state.records.filter(record => record.classification === 'eligible' && !record.result),
      patches: () => calls.filter(call => call.options.method === 'PATCH'),
      detailReads: () => calls.filter(call => call.options.method === 'GET' && /^\/backend-api\/conversation\//.test(call.url.pathname)) };
  }

  test('all 167 matches are deleted in one sequential selection with no phrase, ten-chat cap, or 120-request stop', { timeout: 5000 }, async t => {
    const f = await workflow();
    t.after(() => f.engine.cancel());
    f.engine.startScan();
    await f.engine.job;
    assert.equal(f.engine.state.phase, 'ready', f.engine.state.error);
    assert.equal(f.engine.state.scanComplete, true);
    assert.equal(f.engine.state.inventoryComplete, true);
    assert.equal(f.engine.state.pendingCount, 0);
    assert.equal(f.engine.state.records.length, 169);
    assert.equal(f.eligible().length, 167);
    assert.equal(f.detailReads().length, 0);
    assert.equal(f.patches().length, 0);
    assert.equal(f.calls.length, 8, 'complete inventory still needs only account, Project/history pages, and final identity');
    const ids = f.eligible().map(record => record.id);
    const beforeDelete = f.calls.length;
    f.engine.startDelete({ ids, scanId: f.engine.state.scanId });
    await f.engine.job;
    assert.equal(f.engine.state.phase, 'done', f.engine.state.error);
    assert.equal(f.engine.state.operationCompleted, true);
    assert.deepEqual(f.patches().map(call => call.url.pathname.split('/').at(-1)), ids);
    assert.deepEqual(f.detailReads().map(call => call.url.pathname.split('/').at(-1)), ids);
    assert.equal(f.calls.length - beforeDelete, 1 + 2 + 3 * ids.length, 'each selected chat retains identity, fresh detail, and individual PATCH checks');
    assert.equal(f.engine.state.records.filter(record => record.result === 'deleted').length, 167);
    assert.equal(f.eligible().length, 0);
    assert.ok(f.calls.length > 120);
    assert.equal(f.maxInFlight(), 1, 'the larger selection must not create parallel website requests');
    assert.equal(f.calls.at(-1).time - f.calls[0].time, (f.calls.length - 1) * 1000);
    assert.equal((await f.gate.status()).cooldownUntil, 0);
    assert.equal(f.engine.state.records.find(record => record.id === f.pinnedId).result, null);
    assert.equal(f.engine.state.records.find(record => record.id === f.projectId).result, null);
  });

  test('a server limit after a submitted deletion stops the larger selection without an automatic retry', { timeout: 3000 }, async t => {
    const f = await workflow({ rateLimitPatch: 3 });
    t.after(() => f.engine.cancel());
    f.engine.startScan();
    await f.engine.job;
    const ids = f.eligible().map(record => record.id);
    f.engine.startDelete({ ids, scanId: f.engine.state.scanId });
    await f.engine.job;
    assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.engine.state.errorCode, 'RATE_LIMIT');
    assert.deepEqual(f.patches().map(call => call.url.pathname.split('/').at(-1)), ids.slice(0, 3));
    assert.equal(f.engine.state.records.find(record => record.id === ids[0]).result, 'deleted');
    assert.equal(f.engine.state.records.find(record => record.id === ids[1]).result, 'deleted');
    assert.equal(f.engine.state.records.find(record => record.id === ids[2]).result, 'unknown');
    assert.equal(f.engine.state.records.find(record => record.id === ids[3]).result, null);
    const status = await f.gate.status();
    assert.equal(status.reason, 'cooldown');
    assert.equal(status.retryAt, f.now() + 15000);
    assert.throws(() => f.engine.resumeScan(), error => error.code === 'PAUSE_STATE');
    const before = f.calls.length;
    f.setTime(status.retryAt);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.length, before);
    assert.throws(() => f.engine.startDelete({ ids: [ids[2]], scanId: f.engine.state.scanId }));
    assert.equal(f.patches().length, 3);
  });

  for (const [label, rateLimitAt] of [['the terminal history page', 'history-terminal'], ['the final identity check', 'final-identity']]) {
    test(`a server pause at ${label} cannot publish a completed scan`, { timeout: 3000 }, async t => {
      const f = await workflow({ rateLimitAt });
      t.after(() => f.engine.cancel());
      f.engine.startScan();
      const limited = await f.pause;
      assert.equal(limited.code, 'RATE_LIMIT');
      assert.equal(f.engine.state.phase, 'paused');
      assert.equal(f.engine.state.inventoryComplete, false);
      assert.equal(f.engine.state.scanComplete, false);
      assert.equal(f.engine.state.completedScan, false);
      assert.equal(f.engine.state.scanId, null);
      assert.equal(f.detailReads().length, 0);
      assert.equal(f.patches().length, 0);
      assert.throws(() => f.engine.startDelete({ ids: [A], scanId: 'incomplete' }));
      assert.throws(() => f.engine.startRefreshReview({ scanId: 'incomplete' }));
      assert.throws(() => f.engine.resumeScan(), error => error.code === 'COOLDOWN');
      const before = f.calls.length;
      f.setTime(limited.retryAt);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.calls.length, before);
      f.engine.resumeScan();
      await f.engine.job;
      assert.equal(f.engine.state.phase, 'ready', f.engine.state.error);
      assert.equal(f.engine.state.scanComplete, true);
      assert.equal(f.engine.state.inventoryComplete, true);
      assert.equal(f.eligible().length, 167);
      assert.equal(f.detailReads().length, 0);
      assert.equal(f.patches().length, 0);
    });
  }

  test('a longer actual Retry-After remains authoritative despite the shorter fallback', { timeout: 3000 }, async t => {
    const f = await workflow({ rateLimitAt: 'history-start', retryAfter: '7200' });
    t.after(() => f.engine.cancel());
    f.engine.startScan();
    const limited = await f.pause;
    const status = await f.gate.status();
    assert.equal(limited.code, 'RATE_LIMIT');
    assert.equal(status.reason, 'cooldown');
    assert.equal(status.retryAt, f.now() + 7200000);
    assert.equal(status.retryAt, limited.retryAt);
    assert.equal(f.engine.state.scanComplete, false);
    assert.equal(f.calls.filter(call => call.url.pathname === '/backend-api/conversations').length, 1);
    const before = f.calls.length;
    f.setTime(limited.retryAt);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.length, before);
    f.engine.resumeScan();
    await f.engine.job;
    assert.equal(f.engine.state.scanComplete, true);
    assert.equal(f.eligible().length, 167);
    assert.equal(f.patches().length, 0);
  });

  test('fresh selected details still keep pinned, Project-associated, recent, and unverifiable chats', { timeout: 3000 }, async t => {
    const f = await workflow();
    t.after(() => f.engine.cancel());
    f.engine.startScan();
    await f.engine.job;
    assert.equal(f.eligible().length, 167);
    assert.equal(f.detailReads().length, 0);
    const ids = [2, 66, 100, 130, 166].map(index => f.eligible()[index].id);
    f.setDetail(ids[0], row(ids[0], { is_starred: true }));
    f.setDetail(ids[1], row(ids[1], { gizmo_id: 'g-p-new-project' }));
    f.setDetail(ids[2], row(ids[2], { update_time: new Date(f.now()).toISOString() }));
    f.setDetail(ids[3], row(ids[3], { pinned_time: undefined }));
    f.engine.startDelete({ ids, scanId: f.engine.state.scanId });
    await f.engine.job;
    assert.equal(f.engine.state.phase, 'done', f.engine.state.error);
    assert.deepEqual(f.detailReads().map(call => call.url.pathname.split('/').at(-1)), ids);
    assert.deepEqual(f.patches().map(call => call.url.pathname.split('/').at(-1)), [ids[4]]);
    for (const id of ids.slice(0, 4)) assert.equal(f.engine.state.records.find(record => record.id === id).result, 'skipped');
    for (const id of ids.slice(0, 3)) assert.equal(f.engine.state.records.find(record => record.id === id).classification, 'protected');
    assert.equal(f.engine.state.records.find(record => record.id === ids[3]).classification, 'unverified');
  });
});
