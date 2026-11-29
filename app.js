(() => {
  'use strict';

  const VERSION = '1.4.0';
  const ageOptions = new Set([1, 2, 3, 4, 15, 30, 60, 90, 180, 365]);
  const DAY_MS = 24 * 60 * 60 * 1000;
  const params = new URLSearchParams(location.search);
  const isDemo = params.get('demo') === '1';
  const rawTab = params.get('tab');
  const tabId = /^\d+$/.test(rawTab || '') ? Number(rawTab) : null;
  const $ = (id) => document.getElementById(id);
  const busyPhases = new Set(['scanning', 'deleting', 'stopping', 'paused']);
  const requestLimitCodes = new Set(['RATE_LIMIT', 'REQUEST_BUDGET']);
  const reviewReasons = new Set(['complete', 'batch-ready', 'deletion-reserve', 'manual', 'refreshed', 'request-budget']);
  const tabs = ['eligible', 'protected', 'unverified', 'pending', 'activity'];
  const selected = new Set();
  let state = {
    version: null, phase: 'idle', scanId: null, account: null,
    progress: { current: 0, total: 0, message: '' },
    records: [], events: [], error: null, errorCode: null, retryAt: null, pause: null,
    pendingCount: 0, inventoryComplete: false, deletionBatchLimit: 10, operationCompleted: false,
    reviewReason: null, scanRetryAt: null, reviewExpiresAt: null,
    historyNotice: null, includeArchived: false, keepPinned: true, keepProjects: true, completedScan: false, minAgeDays: 30, cutoffAt: null,
  };
  let activeTab = 'eligible';
  let connected = false;
  let pending = false;
  let connectionError = '';
  let versionMismatch = false;
  let actionError = '';
  let pollingTimer = null;
  let countdownTimer = null;
  let disposed = false;
  let confirmationSnapshot = null;
  let lastRenderSignature = '';
  let observedEngineVersion = null;

  const phaseNames = {
    idle: 'Ready when you are', scanning: 'Scanning chats', ready: 'Review ready',
    deleting: 'Deleting selected chats', stopping: 'Stopping safely', paused: 'Scan paused', done: 'Session complete', error: 'Attention needed',
  };
  const number = (value) => Number(value || 0).toLocaleString();
  const canInteract = () => connected && state.version === VERSION && !versionMismatch && !pending && !busyPhases.has(state.phase) && !waitingForRequestLimit(state);
  const hasScanPolicy = () => !!state.scanId && ageOptions.has(state.minAgeDays) && !!parseDate(state.cutoffAt);
  // Reviewing a saved selection is local. A request wait or expired review only blocks the final network action.
  const canSelect = () => connectedVersion() && state.phase === 'ready' && state.completedScan === true && hasScanPolicy();
  const canDelete = () => canSelect() && !waitingForRequestLimit(state) && reviewIsCurrent(state);
  const isEligible = (record) => record.classification === 'eligible' && (state.keepPinned === false || record.pinned === false) && !record.result;
  const connectedVersion = () => connected && state.version === VERSION && !versionMismatch && !pending;
  const canReviewChecked = () => connectedVersion() && ['scanning', 'paused'].includes(state.phase) && state.inventoryComplete === true;
  const remainingEligible = (source) => source.records.filter((record) => record.classification === 'eligible' && !record.result).length;
  const hasSavedReview = (source) => source.inventoryComplete === true && ((source.phase === 'ready' && source.completedScan === true)
    || (source.phase === 'done' && source.operationCompleted === true && !source.error && !source.errorCode));
  const hasContinuation = (source) => hasSavedReview(source) && source.pendingCount > 0;
  const canContinue = () => canInteract() && hasScanPolicy() && hasContinuation(state) && !waitingForScanCapacity(state);
  const canRefreshReview = () => canInteract() && hasScanPolicy() && hasSavedReview(state);
  const text = (element, value) => { element.textContent = value == null ? '' : String(value); };
  const make = (tag, className, value) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (value != null) text(el, value);
    return el;
  };

  function parseDate(value) {
    if (value == null || value === '') return null;
    let date;
    if (typeof value === 'number') date = new Date(value < 1e12 ? value * 1000 : value);
    else date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function dateLabel(value) {
    const date = parseDate(value);
    return date ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : 'Not available';
  }

  function cutoffLabel(value) {
    const date = parseDate(value);
    return date ? date.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' }) : 'Not available';
  }

  function validDeadline(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  }

  function waitingForRequestLimit(source) {
    return requestLimitCodes.has(source.errorCode) && (!validDeadline(source.retryAt) || source.retryAt > Date.now());
  }

  function waitingForScanCapacity(source) {
    return !!validDeadline(source.scanRetryAt) && source.scanRetryAt > Date.now();
  }

  function reviewIsCurrent(source) {
    return !!validDeadline(source.reviewExpiresAt) && source.reviewExpiresAt > Date.now();
  }

  function canResume() {
    return !isDemo && connected && state.version === VERSION && !versionMismatch && !pending
      && state.phase === 'paused' && requestLimitCodes.has(state.pause?.code)
      && validDeadline(state.pause?.until) !== null && state.pause.until <= Date.now();
  }

  function remainingLabel(until) {
    if (!validDeadline(until)) return 'Waiting for a retry time';
    const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    if (!seconds) return 'Wait ended';
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const rest = seconds % 60;
    return [hours ? `${hours}h` : '', `${minutes}m`, `${rest}s`].filter(Boolean).join(' ');
  }

  function requestLimitMessage(source) {
    const localBudget = source.errorCode === 'REQUEST_BUDGET';
    const base = localBudget
      ? 'Project Keeper reached its own hourly request allowance. This pause is not a ChatGPT 429 response.'
      : 'ChatGPT returned a request-limit response.';
    const until = validDeadline(source.retryAt);
    const wait = !until ? 'A request retry time is not available; network actions remain paused.'
      : until > Date.now() ? `Network actions can be tried after ${cutoffLabel(until)} (${remainingLabel(until)} remaining).`
      : localBudget ? 'The recorded wait has ended. You can choose your next action.'
      : 'The recorded wait has ended. This does not confirm that ChatGPT’s restriction has cleared.';
    const review = source.phase === 'ready' ? ' You can select checked chats and open the deletion review while waiting.' : '';
    const help = localBudget ? '' : ' If ChatGPT messaging is affected, stop or disable Project Keeper and refresh ChatGPT.';
    return `${base} ${wait}${review} Nothing resumes or deletes automatically.${help}`;
  }

  function policySummary() {
    return `${state.keepPinned ? 'Pinned chats kept' : 'Pinned chats allowed'} • ${state.keepProjects ? 'Projects / custom GPTs kept' : 'Projects / custom GPTs allowed'} • Last active >${state.minAgeDays} ${state.minAgeDays === 1 ? 'day' : 'days'} ago`;
  }

  function keepFlag(value, label) {
    if (value === undefined) return true;
    if (typeof value !== 'boolean') throw new Error(`The ${label} rule has an invalid value. No operation can use this review.`);
    return value;
  }

  function samePolicy(left, right) {
    return left.minAgeDays === right.minAgeDays && left.cutoffAt === right.cutoffAt && left.includeArchived === right.includeArchived
      && keepFlag(left.keepPinned, 'pinned-chat') === keepFlag(right.keepPinned, 'pinned-chat')
      && keepFlag(left.keepProjects, 'Project/custom-GPT') === keepFlag(right.keepProjects, 'Project/custom-GPT');
  }

  function recordCounts() {
    const counts = { eligible: 0, protected: 0, unverified: 0, pending: 0, deleted: 0, other: 0 };
    for (const record of state.records) {
      if (record.result === 'deleted') counts.deleted += 1;
      else if (['eligible', 'protected', 'unverified', 'pending'].includes(record.classification)) counts[record.classification] += 1;
      else counts.other += 1;
    }
    return counts;
  }

  function reasonCategory(record) {
    // Match only to fixed labels. Never use raw reasons as diagnostic keys or values.
    const reason = typeof record.resultReason === 'string' ? record.resultReason : typeof record.reason === 'string' ? record.reason : '';
    if (/conflicting history|history entries.*disagree/i.test(reason)) return 'Conflicting history records';
    if (/pin status|pin metadata|pinned status|pin marker/i.test(reason)) return 'Pinned status unavailable';
    if (/non-Project marker|Project metadata|membership.*(?:unavailable|incomplete|unknown|verified)|association.*(?:unavailable|unknown)/i.test(reason)) return 'Project / custom-GPT metadata unavailable';
    if (/last.activity|timestamp|creation date/i.test(reason)) return 'Last-activity time unavailable';
    if (/archived|already hidden|already.*deleted/i.test(reason)) return 'Outside scope or no longer visible';
    if (/conversation IDs|details.*(?:unavailable|verified|match)|metadata is unavailable/i.test(reason)) return 'Conversation details unavailable or inconsistent';
    if (/reviewed age policy|review.*policy.*unavailable/i.test(reason)) return 'Review policy unavailable';
    return 'Other check unavailable';
  }

  function reasonCounts() {
    const counts = new Map();
    for (const record of state.records) {
      if (record.classification !== 'unverified' || record.result === 'deleted') continue;
      const category = reasonCategory(record);
      counts.set(category, (counts.get(category) || 0) + 1);
    }
    return [...counts].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
  }

  function anonymousDiagnostics() {
    const counts = recordCounts();
    const safeCodes = new Set(['RATE_LIMIT', 'REQUEST_BUDGET', 'SCAN_RESERVE', 'NETWORK', 'TIMEOUT', 'SCHEMA', 'INCOMPLETE', 'ACCOUNT', 'IDENTITY', 'VERSION', 'STALE', 'CANCELLED', 'ABORTED', 'NOT_FOUND', 'SELECTION']);
    return {
      application: 'Project Keeper', uiVersion: VERSION, engineVersion: observedEngineVersion || 'unavailable',
      connected, phase: Object.hasOwn(phaseNames, state.phase) ? state.phase : 'unknown',
      reviewReady: state.phase === 'ready' && state.completedScan === true, inventoryComplete: state.inventoryComplete === true,
      operationCompleted: state.operationCompleted === true, keepPinned: state.keepPinned === true, keepProjectsAndCustomGPTs: state.keepProjects === true,
      minAgeDays: ageOptions.has(state.minAgeDays) ? state.minAgeDays : null, includeArchived: state.includeArchived === true,
      deletionBatchLimit: state.deletionBatchLimit,
      reviewReason: reviewReasons.has(state.reviewReason) ? state.reviewReason : null,
      checkedReviewCurrent: reviewIsCurrent(state), waitingForScanCapacity: waitingForScanCapacity(state),
      counts: { eligible: counts.eligible, excluded: counts.protected, couldNotCheck: counts.unverified, pending: counts.pending, deleted: counts.deleted, other: counts.other },
      couldNotCheckReasons: reasonCounts(),
      errorCode: safeCodes.has(state.errorCode) ? state.errorCode : state.errorCode ? 'OTHER' : null,
      pauseCode: requestLimitCodes.has(state.pause?.code) ? state.pause.code : null,
      waitingForRequestLimit: waitingForRequestLimit(state) || (state.phase === 'paused' && !!validDeadline(state.pause?.until) && state.pause.until > Date.now()),
      note: 'Local summary only. No account details, chat identifiers, titles, URLs, raw reasons, or messages are included.',
    };
  }

  async function copyDiagnostics() {
    // Deliberately independent of send(), command(), polling, and account APIs.
    const summary = JSON.stringify(anonymousDiagnostics(), null, 2);
    try {
      if (typeof globalThis.navigator?.clipboard?.writeText !== 'function') throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(summary);
      $('diagnostics-fallback').hidden = true;
      text($('diagnostics-status'), 'Anonymous diagnostics copied. No account requests were made.');
    } catch {
      $('diagnostics-output').value = summary;
      $('diagnostics-fallback').hidden = false;
      $('diagnostics-output').focus();
      $('diagnostics-output').select?.();
      text($('diagnostics-status'), 'Copy the anonymous summary below. No account requests were made.');
    }
  }

  function rejectVersion() {
    const error = new Error(`Project Keeper was updated to ${VERSION}, but this ChatGPT tab is running an older or incompatible version. Refresh the ChatGPT page, then click the Project Keeper icon again. Scanning and deletion are disabled until the versions match.`);
    error.code = 'VERSION_MISMATCH';
    return error;
  }

  function validateBackendState(next) {
    if (!next || typeof next !== 'object') throw new Error('The extension did not receive a valid response. Refresh ChatGPT and reopen Project Keeper.');
    observedEngineVersion = typeof next.version === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(next.version) ? next.version : null;
    if (next.version !== VERSION) throw rejectVersion();
    keepFlag(next.keepPinned, 'pinned-chat');
    keepFlag(next.keepProjects, 'Project/custom-GPT');
    return next;
  }

  function readResponse(response) {
    if (!response || response.ok !== true) {
      const error = new Error(typeof response?.error === 'string' ? response.error : 'The request could not be completed.');
      error.code = response?.errorCode || response?.code || null;
      error.retryAt = validDeadline(response?.retryAt);
      throw error;
    }
    return validateBackendState(response.state);
  }

  function getVisible() {
    const search = $('search-input').value.trim().toLocaleLowerCase();
    const before = $('before-date').value ? new Date(`${$('before-date').value}T00:00:00`) : null;
    return state.records.filter((record) => {
      if (record.result === 'deleted') return false;
      if (record.classification !== activeTab) return false;
      if (search && !String(record.title || 'Untitled chat').toLocaleLowerCase().includes(search)) return false;
      if (before) {
        const updated = parseDate(record.updatedAt);
        if (!updated || updated >= before) return false;
      }
      return true;
    });
  }

  function normalizeState(next) {
    const result = { ...state, ...next };
    result.records = Array.isArray(next.records) ? next.records : [];
    result.events = Array.isArray(next.events) ? next.events : [];
    result.progress = { current: 0, total: 0, message: '', ...(next.progress || {}) };
    result.completedScan = next.completedScan === true;
    result.historyNotice = typeof next.historyNotice === 'string' && next.historyNotice.trim() ? next.historyNotice : null;
    result.errorCode = typeof next.errorCode === 'string' ? next.errorCode : null;
    result.retryAt = validDeadline(next.retryAt);
    result.reviewReason = reviewReasons.has(next.reviewReason) ? next.reviewReason : null;
    result.scanRetryAt = validDeadline(next.scanRetryAt);
    result.reviewExpiresAt = validDeadline(next.reviewExpiresAt);
    result.pause = next.pause && typeof next.pause === 'object' ? {
      code: requestLimitCodes.has(next.pause.code) ? next.pause.code : null,
      until: validDeadline(next.pause.until), message: typeof next.pause.message === 'string' ? next.pause.message : '',
    } : null;
    result.pendingCount = Number.isInteger(next.pendingCount) && next.pendingCount >= 0 ? next.pendingCount : result.records.filter((record) => record.classification === 'pending').length;
    result.inventoryComplete = next.inventoryComplete === true;
    result.operationCompleted = next.operationCompleted === true;
    result.deletionBatchLimit = Number.isInteger(next.deletionBatchLimit) && next.deletionBatchLimit > 0 ? Math.min(next.deletionBatchLimit, 10) : 10;
    result.keepPinned = keepFlag(next.keepPinned, 'pinned-chat');
    result.keepProjects = keepFlag(next.keepProjects, 'Project/custom-GPT');
    result.version = next.version;
    // A missing policy must not inherit a cutoff from a previous scan.
    result.minAgeDays = ageOptions.has(next.minAgeDays) ? next.minAgeDays : null;
    result.cutoffAt = typeof next.cutoffAt === 'string' && parseDate(next.cutoffAt) ? next.cutoffAt : null;
    if (!Object.hasOwn(phaseNames, result.phase)) result.phase = 'error';
    return result;
  }

  function applyState(next) {
    validateBackendState(next);
    if (state.version === null || next.scanId !== state.scanId) {
      selected.clear();
      $('include-archived').checked = next.includeArchived === true;
      $('minimum-age').value = String(ageOptions.has(next.minAgeDays) ? next.minAgeDays : 30);
      $('keep-pinned').checked = keepFlag(next.keepPinned, 'pinned-chat');
      $('keep-projects').checked = keepFlag(next.keepProjects, 'Project/custom-GPT');
    }
    state = normalizeState(next);
    versionMismatch = false;
    const eligibleIds = new Set(state.records.filter(isEligible).map((record) => record.id));
    for (const id of selected) if (!eligibleIds.has(id)) selected.delete(id);
    while (selected.size > state.deletionBatchLimit) selected.delete([...selected].at(-1));
    render();
    scheduleCountdown();
  }

  async function send(action, extra = {}) {
    if (isDemo) throw new Error('Preview mode cannot connect to ChatGPT or delete chats.');
    if (!Number.isSafeInteger(tabId) || tabId < 0) throw new Error('Open ChatGPT in a tab, then click the Project Keeper extension icon in that tab.');
    if (!globalThis.chrome?.tabs?.sendMessage) throw new Error('Load this folder as a Chrome extension, then open it using its toolbar icon on ChatGPT.');
    if (['START_SCAN', 'DELETE', 'RESUME_SCAN', 'REVIEW_CHECKED', 'CONTINUE_SCAN', 'REFRESH_REVIEW'].includes(action)) {
      // Recheck the injected script now, not only the version observed by polling.
      // In particular, never send a DELETE command to a v1.0 script that lacks the new policy.
      if (state.version !== VERSION || versionMismatch) throw rejectVersion();
      if (action === 'RESUME_SCAN' && (state.phase !== 'paused' || !requestLimitCodes.has(state.pause?.code)
        || !validDeadline(state.pause?.until) || state.pause.until > Date.now())) {
        throw new Error('This scan cannot resume yet. Leave it paused until the displayed wait has ended.');
      }
      if (action === 'REVIEW_CHECKED' && (!['scanning', 'paused'].includes(state.phase) || state.inventoryComplete !== true)) {
        throw new Error('The chat inventory must finish loading before checked chats can be reviewed.');
      }
      if (action === 'CONTINUE_SCAN' && (!hasContinuation(state) || !hasScanPolicy() || waitingForRequestLimit(state) || waitingForScanCapacity(state))) {
        throw new Error('More checks are not available yet. You can still review the chats already checked.');
      }
      if (action === 'REFRESH_REVIEW' && (!hasSavedReview(state) || !hasScanPolicy() || waitingForRequestLimit(state))) {
        throw new Error('This checked review cannot be refreshed yet. Review its current status and any request wait.');
      }
      const preflight = readResponse(await chrome.tabs.sendMessage(tabId, { channel: 'project-keeper', action: 'GET_STATE', clientVersion: VERSION }));
      if (action === 'RESUME_SCAN') {
        // In-progress scans can legitimately have a null scanId.
        if (preflight.phase !== 'paused' || !requestLimitCodes.has(preflight.pause?.code)
          || !validDeadline(preflight.pause?.until) || preflight.pause.until > Date.now()
          || preflight.scanId !== state.scanId || !samePolicy(preflight, state)) {
          applyState(preflight);
          throw new Error('The saved scan or wait has changed. Review its current status before resuming.');
        }
      } else if (action === 'REVIEW_CHECKED') {
        // This checkpoints local scan work; an account cooldown must not prevent it.
        if (!['scanning', 'paused'].includes(preflight.phase) || preflight.inventoryComplete !== true
          || preflight.scanId !== state.scanId || !samePolicy(preflight, state)) {
          applyState(preflight);
          throw new Error('The scan status or rules changed. Review its current status before opening checked chats.');
        }
      } else if (busyPhases.has(preflight.phase) || waitingForRequestLimit(preflight)) {
        applyState(preflight);
        if (waitingForRequestLimit(preflight)) {
          const error = new Error(typeof preflight.error === 'string' ? preflight.error : 'A request limit is still active.');
          error.code = preflight.errorCode;
          error.retryAt = preflight.retryAt;
          throw error;
        }
        throw new Error(preflight.phase === 'paused' ? 'This scan is paused. Review checked chats now if the inventory is complete, or use Resume checking after the wait.' : 'An operation is already in progress. Wait for it to finish or stop it.');
      }
      if (action === 'CONTINUE_SCAN' && (preflight.scanId !== extra.scanId || !samePolicy(preflight, state) || !hasContinuation(preflight) || waitingForScanCapacity(preflight))) {
        applyState(preflight);
        throw new Error(waitingForScanCapacity(preflight) ? 'More checks are waiting for request capacity. You can still review the chats already checked.' : 'This saved review has changed or the previous operation did not finish. Review the current state before checking more chats.');
      }
      if (action === 'REFRESH_REVIEW' && (preflight.scanId !== extra.scanId || !samePolicy(preflight, state) || !hasSavedReview(preflight))) {
        applyState(preflight);
        throw new Error('This saved review changed or the previous operation did not finish. Review the current state before refreshing checked chats.');
      }
      if (action === 'DELETE' && (preflight.phase !== 'ready' || preflight.scanId !== extra.scanId || preflight.completedScan !== true
        || !samePolicy(preflight, state) || !reviewIsCurrent(preflight) || !Array.isArray(extra.ids) || extra.ids.length < 1
        || extra.ids.length > Math.min(preflight.deletionBatchLimit || 10, state.deletionBatchLimit))) {
        applyState(preflight);
        throw new Error(!reviewIsCurrent(preflight) ? 'This checked review has expired. Use Refresh checked review, then select and confirm a new batch. Pending chats do not need to be checked first.' : 'This review, its rules, or its batch selection has changed. Review the current state before deleting chats.');
      }
    }
    const response = await chrome.tabs.sendMessage(tabId, { channel: 'project-keeper', action, clientVersion: VERSION, ...extra });
    return readResponse(response);
  }

  async function refresh() {
    if (isDemo || disposed || pending) return;
    try {
      const next = await send('GET_STATE');
      connected = true;
      connectionError = '';
      if (versionMismatch) actionError = '';
      applyState(next);
    } catch (error) {
      connected = false;
      versionMismatch = error?.code === 'VERSION_MISMATCH';
      if (versionMismatch) selected.clear();
      connectionError = versionMismatch ? safeError(error) : 'The ChatGPT tab is unavailable. Keep it open, refresh it if needed, then click the Project Keeper icon there to reconnect. ' + safeError(error);
      render();
    } finally {
      schedulePoll();
    }
  }

  function schedulePoll() {
    clearTimeout(pollingTimer);
    if (isDemo || disposed || !Number.isSafeInteger(tabId)) return;
    pollingTimer = setTimeout(refresh, busyPhases.has(state.phase) ? 1200 : 4000);
  }

  function scheduleCountdown() {
    clearTimeout(countdownTimer);
    if (disposed || isDemo) return;
    const deadlines = [state.phase === 'paused' ? validDeadline(state.pause?.until) : null,
      requestLimitCodes.has(state.errorCode) ? validDeadline(state.retryAt) : null,
      hasSavedReview(state) ? validDeadline(state.scanRetryAt) : null,
      state.phase === 'ready' ? validDeadline(state.reviewExpiresAt) : null];
    if (deadlines.some((deadline) => deadline && deadline > Date.now())) {
      countdownTimer = setTimeout(() => { render(); scheduleCountdown(); }, 1000);
    }
  }

  function safeError(error) {
    return typeof error?.message === 'string' ? error.message : 'Please refresh ChatGPT and try again.';
  }

  async function command(action, extra = {}) {
    if (pending || isDemo) return;
    pending = true;
    actionError = '';
    render();
    try {
      const next = await send(action, extra);
      connected = true;
      connectionError = '';
      applyState(next);
    } catch (error) {
      if (error?.code === 'VERSION_MISMATCH') {
        connected = false;
        versionMismatch = true;
        selected.clear();
        connectionError = safeError(error);
      }
      if (requestLimitCodes.has(error?.code)) {
        state = { ...state, error: safeError(error), errorCode: error.code, retryAt: validDeadline(error.retryAt) };
        if (state.phase === 'paused') state.pause = { code: error.code, until: validDeadline(error.retryAt), message: safeError(error) };
      }
      if (error?.code === 'SCAN_RESERVE') state = { ...state, scanRetryAt: validDeadline(error.retryAt) };
      actionError = safeError(error);
      render();
    } finally {
      pending = false;
      render();
      schedulePoll();
      scheduleCountdown();
    }
  }

  function render() {
    const busy = busyPhases.has(state.phase);
    const paused = state.phase === 'paused';
    const limitedFailure = !paused && requestLimitCodes.has(state.errorCode);
    const counts = recordCounts();
    for (const key of ['eligible', 'protected', 'unverified', 'pending']) {
      text($(`count-${key}`), state.scanId || state.records.length ? number(counts[key]) : '—');
      text($(`tab-count-${key}`), number(counts[key]));
    }
    text($('count-deleted'), number(counts.deleted));
    text($('tab-count-activity'), number(state.events.length));
    text($('connection-label'), isDemo ? 'Sample account · preview only' : connected ? 'Connected to ChatGPT' : 'ChatGPT connection needed');
    $('connection-dot').className = `status-dot ${connected ? 'connected' : 'disconnected'}`;
    const accountParts = state.account ? [state.account.label, state.account.email].filter(Boolean) : [];
    text($('account-label'), accountParts.length ? accountParts.join(' · ') : 'Account appears after scanning');
    if (state.account?.id) $('account-label').title = `Account: ${state.account.id}`;
    else $('account-label').removeAttribute('title');
    text($('phase-badge'), isDemo ? 'Interactive preview' : phaseNames[state.phase] || 'Attention needed');
    $('phase-badge').className = `phase-badge${busy ? ' busy' : state.phase === 'error' ? ' error' : ''}`;
    $('scan-button').disabled = !canInteract();
    text($('scan-button').querySelector('span'), paused ? 'Scan paused' : waitingForRequestLimit(state) ? 'Wait before scanning' : state.scanId ? 'Scan again' : 'Scan chats');
    $('include-archived').disabled = busy || pending;
    $('minimum-age').disabled = busy || pending;
    $('keep-pinned').disabled = busy || pending;
    $('keep-projects').disabled = busy || pending;
    text($('age-unit'), Number($('minimum-age').value) === 1 ? 'day ago' : 'days ago');
    const changedSettings = !!state.scanId && ($('include-archived').checked !== state.includeArchived || Number($('minimum-age').value) !== state.minAgeDays
      || $('keep-pinned').checked !== state.keepPinned || $('keep-projects').checked !== state.keepProjects);
    text($('next-scan-note'), changedSettings ? 'Settings changed. Scan again to apply them; the current review keeps its original rules.' : 'These settings apply to the next scan.');
    $('next-scan-note').classList.toggle('settings-changed', changedSettings);
    $('scan-policy').hidden = !hasScanPolicy();
    $('history-note').hidden = !state.historyNotice;
    text($('history-note'), state.historyNotice);
    $('batch-limit-note').hidden = !state.completedScan;
    text($('batch-limit-note'), `Select at most ${number(state.deletionBatchLimit)} eligible chats per deletion batch.${counts.pending ? ` ${number(counts.pending)} ${counts.pending === 1 ? 'chat is' : 'chats are'} still Pending. Their checks do not need to finish before you delete a checked batch.` : ''}`);
    if (hasScanPolicy()) {
      text($('scan-policy-summary'), policySummary());
      text($('scan-cutoff'), cutoffLabel(state.cutoffAt));
      $('scan-cutoff').dateTime = state.cutoffAt;
      $('scan-cutoff').title = state.cutoffAt;
      text($('scan-archive-scope'), state.includeArchived ? ' · archived chats included' : ' · archived chats excluded');
    }
    $('export-button').disabled = !state.records.length;
    text($('diagnostics-version'), `UI ${VERSION} · Engine ${observedEngineVersion || 'not connected'}`);
    $('review-checked-button').hidden = !['scanning', 'paused'].includes(state.phase);
    $('review-checked-button').disabled = !canReviewChecked();
    text($('review-checked-button'), 'Review checked chats now');
    $('refresh-review-button').hidden = !hasSavedReview(state);
    $('refresh-review-button').disabled = !canRefreshReview();
    text($('refresh-review-button'), state.phase === 'done' ? 'Review remaining checked chats' : 'Refresh checked review');
    $('continue-scan-button').hidden = !hasContinuation(state);
    $('continue-scan-button').disabled = !canContinue();
    text($('continue-scan-button'), 'Check more chats');
    text($('review-action-note'), ['scanning', 'paused'].includes(state.phase)
      ? state.inventoryComplete ? 'Open a review now; you do not need to finish the remaining checks.' : 'The chat inventory must finish loading before you can review checked chats.'
      : state.phase === 'done' && !state.operationCompleted ? 'This operation did not finish. Its review cannot be renewed.'
      : hasContinuation(state) && waitingForScanCapacity(state) ? `More checks available after ${cutoffLabel(state.scanRetryAt)}. Already checked chats can still be reviewed.`
      : hasSavedReview(state) ? 'Refreshing renews the checked review. Check more chats processes Pending chats.' : '');
    $('reason-summary').hidden = activeTab !== 'unverified' || !counts.unverified;
    if (activeTab === 'unverified' && counts.unverified) {
      const fragment = document.createDocumentFragment();
      for (const { category, count } of reasonCounts()) {
        const li = make('li');
        li.append(make('span', '', category), make('strong', '', number(count)));
        fragment.append(li);
      }
      $('reason-counts').replaceChildren(fragment);
    }
    const errorMessage = connectionError || (limitedFailure ? requestLimitMessage(state) : actionError || (paused ? '' : state.error) || '');
    $('notice').hidden = !errorMessage;
    $('notice').classList.toggle('notice-budget', !connectionError && limitedFailure && state.errorCode === 'REQUEST_BUDGET');
    text($('notice-title'), versionMismatch ? 'Refresh ChatGPT to finish updating' : connectionError ? 'Reconnect your ChatGPT tab' : limitedFailure ? state.errorCode === 'REQUEST_BUDGET' ? 'Project Keeper’s request budget reached' : 'ChatGPT limited requests' : 'Please review before continuing');
    text($('notice-message'), errorMessage);
    $('open-chatgpt').hidden = !connectionError;
    $('pause-panel').hidden = !paused;
    $('pause-review-checked-button').hidden = !paused || !state.inventoryComplete;
    $('pause-review-checked-button').disabled = !canReviewChecked();
    if (paused) {
      const localBudget = state.pause?.code === 'REQUEST_BUDGET';
      text($('pause-heading'), localBudget ? 'Project Keeper’s request budget reached' : 'ChatGPT limited requests');
      text($('pause-message'), localBudget ? 'Project Keeper paused at its own hourly request allowance. This pause is not a ChatGPT 429 response. Your checked chats and remaining inventory are saved in memory.' : 'ChatGPT returned a request-limit response. Your checked chats and remaining inventory are saved in memory.');
      text($('pause-review-checked-button'), `Review checked chats now${remainingEligible(state) ? ` (${number(remainingEligible(state))} eligible)` : ''}`);
      text($('pause-review-note'), state.inventoryComplete ? 'You can open the checked review immediately. Pending chats stay for later; only network actions must wait.' : 'The chat inventory must finish loading before a checked review can open.');
      text($('pause-countdown'), remainingLabel(state.pause?.until));
      text($('pause-until'), validDeadline(state.pause?.until) ? `More network work can be tried after ${cutoffLabel(state.pause.until)}.` : 'A valid retry time is not available. Network work remains paused.');
      text($('pause-manual-note'), localBudget ? 'The wait applies to network requests. Reviewing already checked chats is available now. Nothing resumes automatically.' : 'The wait does not confirm that ChatGPT’s restriction has cleared. Nothing resumes automatically.');
      text($('pause-help'), localBudget ? 'The request allowance is shared across Project Keeper tabs. You can review checked chats now, stop the scan, or choose Resume checking after the wait to check more.' : 'If normal ChatGPT messaging is affected, stop or disable Project Keeper and refresh ChatGPT. Review checked chats remains a local action.');
    }
    renderReviewGuidance();
    $('resume-button').disabled = !canResume();
    $('pause-stop-button').disabled = !connected || pending;
    $('progress-panel').hidden = !busy || paused;
    text($('progress-message'), state.progress.message || phaseNames[state.phase]);
    $('stop-button').disabled = pending || state.phase === 'stopping';
    text($('stop-button'), state.phase === 'stopping' ? 'Stopping…' : 'Stop');
    if (Number.isFinite(state.progress.total) && state.progress.total > 0) {
      $('operation-progress').max = state.progress.total;
      $('operation-progress').value = Math.min(Number(state.progress.current) || 0, state.progress.total);
    } else $('operation-progress').removeAttribute('value');
    text($('progress-note'), state.phase === 'deleting' || state.phase === 'stopping'
      ? 'Keep your ChatGPT tab open. Stop prevents additional deletions; a request already sent may finish.'
      : 'Keep your ChatGPT tab open. Chats are being checked, with no deletions.');
    text($('review-subtitle'), paused ? state.inventoryComplete ? 'You can review the checked chats now. Finishing all Pending checks is optional.' : 'Checks are paused in memory. The inventory must finish loading before a checked review can open.'
      : state.phase === 'scanning' ? 'Checking candidates with spaced requests. Pending chats have not been checked yet.'
      : state.phase === 'deleting' ? 'Your confirmed selection is being processed. See Activity for each result.'
      : state.phase === 'stopping' ? 'Stopping the current operation. A request already sent may finish.'
      : state.phase === 'done' ? state.operationCompleted ? 'The deletion batch finished. Review remaining checked chats, or choose Check more chats for Pending items.' : 'The operation did not finish. Review Activity before taking another action.'
      : state.phase === 'ready' && waitingForRequestLimit(state) ? 'Select checked chats and open a deletion review now. The final deletion request waits for the displayed deadline.'
      : limitedFailure ? state.errorCode === 'REQUEST_BUDGET' ? 'Project Keeper’s own request allowance is paused. Local review remains available when a checked review is ready.' : 'ChatGPT limited requests. See the wait and guidance above.'
      : state.scanId && (!state.completedScan || !hasScanPolicy()) ? 'This review is incomplete or no longer current. Scan again before selecting chats.'
      : state.pendingCount > 0 ? 'Checked chats are ready for review. Pending chats do not need to be checked before you delete a checked batch.'
      : 'You choose what goes. No chats are selected automatically.');

    const visible = getVisible();
    const selectableVisible = visible.filter(isEligible);
    const selectedVisible = selectableVisible.filter((record) => selected.has(record.id)).length;
    const capacity = Math.max(0, state.deletionBatchLimit - selected.size);
    const allCheck = $('select-all-visible');
    allCheck.checked = !!selectableVisible.length && selectedVisible === selectableVisible.length;
    allCheck.indeterminate = selectedVisible > 0 && selectedVisible < selectableVisible.length;
    allCheck.disabled = !canSelect() || !selectableVisible.length || activeTab !== 'eligible' || (!capacity && !selectedVisible);
    allCheck.setAttribute('aria-label', `Select up to ${state.deletionBatchLimit} eligible chats in this view`);
    allCheck.hidden = activeTab !== 'eligible';
    $('select-visible').disabled = !canSelect() || !selectableVisible.some((record) => !selected.has(record.id)) || !capacity;
    text($('select-visible'), capacity ? `Select up to ${capacity} visible` : `Batch full (${state.deletionBatchLimit})`);
    $('clear-selection').disabled = !selected.size || busy || pending;
    $('clear-selection').hidden = activeTab !== 'eligible';
    $('select-visible').hidden = activeTab !== 'eligible';
    $('selection-toolbar').querySelector('.toolbar-dot').hidden = activeTab !== 'eligible';
    text($('visible-count'), `${number(visible.length)} ${visible.length === 1 ? 'chat' : 'chats'}${$('search-input').value || $('before-date').value ? ' shown' : ''}`);
    $('clear-filters').hidden = !$('search-input').value && !$('before-date').value;
    $('filter-toolbar').hidden = activeTab === 'activity';
    $('selection-toolbar').hidden = activeTab === 'activity';
    $('table-wrapper').hidden = activeTab === 'activity' || !visible.length;
    $('activity-list').hidden = activeTab !== 'activity' || !state.events.length;
    const empty = activeTab === 'activity' ? !state.events.length : !visible.length;
    $('empty-state').hidden = !empty;
    $('intro-steps').hidden = !!state.scanId || state.records.length > 0 || activeTab !== 'eligible';
    if (empty) renderEmpty();

    const tableSignature = JSON.stringify({ visible, activeTab, selected: [...selected], selectable: canSelect(), events: activeTab === 'activity' ? state.events : [] });
    if (tableSignature !== lastRenderSignature) {
      if (activeTab === 'activity') renderEvents();
      else renderRows(visible);
      lastRenderSignature = tableSignature;
    }

    $('selection-bar').hidden = !selected.size || busy;
    text($('selected-count'), `${number(selected.size)} / ${number(state.deletionBatchLimit)} chats selected`);
    const hiddenSelected = [...selected].filter((id) => !visible.some((record) => record.id === id)).length;
    text($('selection-hint'), hiddenSelected ? `${number(hiddenSelected)} selected ${hiddenSelected === 1 ? 'chat is' : 'chats are'} outside this view. Your full selection will be reviewed.`
      : isDemo ? 'Preview only. Sample chats cannot be deleted.' : `Only this selection is considered. Maximum ${state.deletionBatchLimit} chats per deletion batch.`);
    $('review-delete-button').disabled = !canSelect();
    $('bottom-clear').disabled = pending;
    validateConfirmation();
  }

  function renderReviewGuidance() {
    const available = hasSavedReview(state) && hasScanPolicy();
    $('review-guidance').hidden = !available;
    if (!available) return;
    const eligible = remainingEligible(state);
    const pendingCopy = state.pendingCount ? ` ${number(state.pendingCount)} chats remain Pending; they do not need to be checked before deleting already eligible chats.` : '';
    let heading = 'Checked chats are ready';
    let message = `Choose up to ${state.deletionBatchLimit} eligible chats, then review and confirm that batch.${pendingCopy}`;
    if (state.phase === 'done') {
      heading = eligible ? 'Review remaining checked chats' : 'Your deletion batch finished';
      message = eligible ? `${number(eligible)} eligible chats remain from the saved checks. Review remaining checked chats renews those checks without checking Pending chats.${pendingCopy}`
        : `There are no remaining eligible chats from the saved checks.${state.pendingCount ? ' Choose Check more chats to check the next part of your saved inventory.' : ' Review Activity for this batch’s results.'}`;
    } else if (waitingForRequestLimit(state)) {
      heading = 'Review checked chats while network requests wait';
      message = `Select up to ${state.deletionBatchLimit} eligible chats and open the deletion review now. Final deletion and checked-review refresh wait for the request deadline.${pendingCopy}`;
    } else if (!reviewIsCurrent(state)) {
      heading = 'Refresh the checked review before deleting';
      message = `You can still select chats and open a deletion review. Refresh checked review renews the saved review without checking Pending chats; select and confirm again after it finishes.${pendingCopy}`;
    } else if (state.reviewReason === 'deletion-reserve') {
      heading = 'A checked batch is ready for deletion';
      message = `Scanning stopped early to preserve estimated request capacity for deletion. Select up to ${state.deletionBatchLimit} eligible chats now.${pendingCopy}${waitingForScanCapacity(state) ? ` Check more chats is available after ${cutoffLabel(state.scanRetryAt)}.` : ''}`;
    } else if (state.reviewReason === 'request-budget') {
      heading = 'Choose a new batch when you are ready';
      message = `The previous request allowance paused the operation. Recorded results have been kept; nothing is queued for automatic deletion. Select and confirm a new batch.${pendingCopy}`;
    }
    text($('review-guidance-heading'), heading);
    text($('review-guidance-message'), message);
    text($('review-expiry-note'), state.phase !== 'ready' ? 'Review remaining checked chats opens a fresh review using the same saved rules.'
      : reviewIsCurrent(state) ? `Checked review valid until ${cutoffLabel(state.reviewExpiresAt)}. Each deletion still rechecks the selected chats.`
      : 'The checked review needs renewal before deletion. Refreshing does not check additional Pending chats.');
  }

  function renderEmpty() {
    let title;
    let description;
    if (activeTab === 'activity') {
      title = 'Your activity will appear here.';
      description = 'Scans, skipped chats, and deletion results are recorded for this session.';
    } else if (state.phase === 'paused') {
      title = 'Your scan is paused.';
      description = 'The saved scan is waiting for your decision. It sends no ChatGPT requests while paused and never resumes automatically.';
    } else if (requestLimitCodes.has(state.errorCode)) {
      title = state.errorCode === 'REQUEST_BUDGET' ? 'Project Keeper’s requests are paused.' : 'ChatGPT limited requests.';
      description = state.errorCode === 'REQUEST_BUDGET' ? 'See the extension’s request-budget wait above. A ready review still allows local selection; network work waits for the deadline.' : 'See the request-limit message above. If normal ChatGPT messaging is affected, stop or disable Project Keeper and refresh ChatGPT.';
    } else if (!state.scanId && !state.records.length) {
      title = 'A clearer history starts here.';
      description = 'Scan your chats to see what can be cleared and what will be kept.';
    } else if (state.phase === 'scanning') {
      title = 'Checking your conversations…';
      description = 'Your review fills in as chats are checked. Nothing is being deleted.';
    } else if ($('search-input').value || $('before-date').value) {
      title = 'No chats match these filters.';
      description = 'Try a different title or clear the date filter to see more conversations.';
    } else if (activeTab === 'protected') {
      title = 'No excluded chats listed in this review.';
      description = 'Chats outside the rules saved with this review appear here. The review covers only the inventory found.';
    } else if (activeTab === 'unverified') {
      title = 'No chats in “Couldn’t check.”';
      description = 'Chats whose required verification could not be completed would appear here. Unchecked chats have their own Pending tab.';
    } else if (activeTab === 'pending') {
      title = 'No pending checks in this review.';
      description = 'Pending contains chats that have not been checked yet. It does not mean they failed verification.';
    } else {
      title = 'No eligible chats to show.';
      description = state.phase === 'done' ? 'Check Activity for the results. A healthy completed batch can be followed by a review of remaining chats.' : 'Excluded, pending, and unverifiable chats remain outside the deletion queue.';
    }
    text($('empty-title'), title);
    text($('empty-description'), description);
  }

  function renderRows(records) {
    const fragment = document.createDocumentFragment();
    for (const record of records) {
      const tr = make('tr', selected.has(record.id) ? 'selected' : '');
      const selectCell = make('td', 'select-cell');
      if (isEligible(record)) {
        const checkbox = make('input');
        checkbox.type = 'checkbox';
        checkbox.checked = selected.has(record.id);
        checkbox.disabled = !canSelect() || (!selected.has(record.id) && selected.size >= state.deletionBatchLimit);
        checkbox.setAttribute('aria-label', `Select ${record.title || 'Untitled chat'}`);
        checkbox.addEventListener('change', () => {
          if (!canSelect()) return;
          if (!checkbox.checked) selected.delete(record.id);
          else if (selected.has(record.id) || selected.size < state.deletionBatchLimit) selected.add(record.id);
          render();
        });
        selectCell.append(checkbox);
      } else {
        const icon = make('span', 'row-shield', record.classification === 'protected' ? '◇' : '—');
        icon.setAttribute('aria-hidden', 'true');
        selectCell.append(icon);
      }
      const titleCell = make('td');
      const title = make('div', 'chat-title');
      // Conversation titles are untrusted: all data is inserted as text, never HTML.
      const name = make('span', '', record.title || 'Untitled chat');
      title.append(name);
      if (record.archived) title.append(make('span', 'archived-badge', 'Archived'));
      if (record.pinned === true) title.append(make('span', 'pinned-badge', 'Pinned'));
      titleCell.append(title);
      titleCell.append(make('div', 'chat-detail', record.resultReason || record.reason || ''));
      const updatedCell = make('td', 'updated-cell');
      updatedCell.append(make('span', 'chat-updated', dateLabel(record.updatedAt)));
      const statusCell = make('td', 'status-cell');
      const status = record.result || record.classification;
      const labels = { eligible: 'Eligible', protected: 'Excluded', unverified: 'Couldn’t check', pending: 'Pending', deleted: 'Deleted', skipped: 'Kept', failed: 'Failed', unknown: 'Check in ChatGPT' };
      let statusLabel = labels[status] || 'Couldn’t check';
      if (status === 'protected') {
        if (record.pinned === true && state.keepPinned) statusLabel = 'Pinned · excluded';
        else if (hasScanPolicy() && parseDate(record.updatedAt) >= parseDate(state.cutoffAt)) statusLabel = 'Recent · excluded';
      }
      statusCell.append(make('span', `row-status ${Object.hasOwn(labels, status) ? status : 'unverified'}`, statusLabel));
      tr.append(selectCell, titleCell, updatedCell, statusCell);
      fragment.append(tr);
    }
    $('chat-rows').replaceChildren(fragment);
  }

  function renderEvents() {
    const fragment = document.createDocumentFragment();
    for (const event of [...state.events].reverse()) {
      const li = make('li', 'activity-item');
      const knownKinds = new Set(['error', 'failed', 'success', 'deleted', 'warning', 'info']);
      const dot = make('span', `activity-dot ${knownKinds.has(event.kind) ? event.kind : 'info'}`);
      dot.setAttribute('aria-hidden', 'true');
      const time = parseDate(event.time);
      const timestamp = make('time', 'activity-time', time ? time.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
      if (time) timestamp.dateTime = time.toISOString();
      li.append(dot, timestamp, make('span', 'activity-message', event.message));
      fragment.append(li);
    }
    $('activity-list').replaceChildren(fragment);
  }

  function setTab(tab, focus = false) {
    if (!tabs.includes(tab)) return;
    activeTab = tab;
    for (const element of document.querySelectorAll('.review-tab')) {
      const active = element.dataset.tab === tab;
      element.classList.toggle('active', active);
      element.setAttribute('aria-selected', String(active));
      element.tabIndex = active ? 0 : -1;
    }
    $('review-content').setAttribute('aria-labelledby', `tab-${tab}`);
    if (focus) $(`tab-${tab}`).focus();
    render();
  }

  function selectVisible(checked = true) {
    if (!canSelect() || activeTab !== 'eligible') return;
    for (const record of getVisible().filter(isEligible)) {
      if (!checked) selected.delete(record.id);
      else if (selected.has(record.id) || selected.size < state.deletionBatchLimit) selected.add(record.id);
    }
    render();
  }

  function clearSelection() {
    if (busyPhases.has(state.phase) || pending) return;
    selected.clear();
    render();
  }

  function openConfirmation() {
    if (!canSelect() || !selected.size || selected.size > state.deletionBatchLimit) return;
    confirmationSnapshot = { ids: [...selected], scanId: state.scanId, minAgeDays: state.minAgeDays, cutoffAt: state.cutoffAt,
      keepPinned: state.keepPinned, keepProjects: state.keepProjects, includeArchived: state.includeArchived, deletionBatchLimit: state.deletionBatchLimit, phrase: `DELETE ${selected.size}` };
    text($('dialog-count'), number(selected.size));
    text($('dialog-account'), state.account ? `Account: ${[state.account.label, state.account.email].filter(Boolean).join(' · ')}` : '');
    text($('dialog-policy-summary'), policySummary());
    text($('dialog-cutoff'), `Last activity before ${cutoffLabel(state.cutoffAt)}. ${state.includeArchived ? 'Archived chats are included.' : 'Archived chats are excluded.'}`);
    text($('confirmation-phrase'), confirmationSnapshot.phrase);
    $('confirmation-input').placeholder = confirmationSnapshot.phrase;
    $('confirmation-input').value = '';
    text($('confirmation-note'), isDemo ? 'Preview mode cannot delete chats. Load the extension on your ChatGPT tab to use it.' : 'This applies only to the selection shown above.');
    text($('confirm-delete'), isDemo ? 'Preview only' : 'Delete selected chats');
    validateConfirmation();
    $('delete-dialog').showModal();
    $('confirmation-input').focus();
  }

  function validateConfirmation() {
    const unchanged = confirmationSnapshot && confirmationSnapshot.scanId === state.scanId
      && confirmationSnapshot.minAgeDays === state.minAgeDays && confirmationSnapshot.cutoffAt === state.cutoffAt
      && confirmationSnapshot.keepPinned === state.keepPinned && confirmationSnapshot.keepProjects === state.keepProjects
      && confirmationSnapshot.includeArchived === state.includeArchived && confirmationSnapshot.deletionBatchLimit === state.deletionBatchLimit
      && confirmationSnapshot.ids.length === selected.size
      && confirmationSnapshot.ids.every((id) => selected.has(id));
    const waiting = waitingForRequestLimit(state);
    const expired = !reviewIsCurrent(state);
    $('confirmation-block-note').hidden = isDemo || (!waiting && !expired);
    const waitUntil = validDeadline(state.retryAt) ? ` until ${cutoffLabel(state.retryAt)} (${remainingLabel(state.retryAt)} remaining)` : ' until a valid retry time is available';
    text($('confirmation-network-note'), waiting
      ? `${state.errorCode === 'REQUEST_BUDGET' ? 'Project Keeper’s own request budget pauses' : 'ChatGPT’s request limit pauses'} final deletion${waitUntil}. ${expired ? 'This review also needs a checked-only refresh before deletion. ' : ''}Nothing is queued; you must explicitly confirm after the wait.`
      : expired ? 'This checked review has expired. Refresh it without checking Pending chats, then select and confirm a new batch.' : '');
    $('dialog-refresh-review').hidden = isDemo || !expired || !hasSavedReview(state);
    $('dialog-refresh-review').disabled = !canRefreshReview();
    $('confirm-delete').disabled = isDemo || !canDelete() || selected.size > state.deletionBatchLimit || !unchanged || $('confirmation-input').value !== confirmationSnapshot?.phrase;
  }

  function exportReview() {
    if (!state.records.length) return;
    const report = {
      application: 'Project Keeper', version: VERSION, exportedAt: new Date().toISOString(),
      previewOnly: isDemo, scanId: state.scanId, phase: state.phase, completedScan: state.completedScan,
      account: state.account ? { label: state.account.label || '', email: state.account.email || '', id: state.account.id || '' } : null,
      includeArchived: state.includeArchived, minAgeDays: state.minAgeDays, cutoffAt: state.cutoffAt, historyNotice: state.historyNotice,
      keepPinned: state.keepPinned, keepProjects: state.keepProjects,
      pendingCount: state.pendingCount, inventoryComplete: state.inventoryComplete, deletionBatchLimit: state.deletionBatchLimit, operationCompleted: state.operationCompleted,
      reviewReason: state.reviewReason, scanRetryAt: state.scanRetryAt, reviewExpiresAt: state.reviewExpiresAt,
      pause: state.pause ? { code: state.pause.code, until: state.pause.until, message: state.pause.message } : null,
      errorCode: state.errorCode, retryAt: state.retryAt,
      requestControls: { minimumSpacingSeconds: 10, maxRequestsPerHour: 120, newlyEligiblePerReview: 10, autoResume: false, autoDelete: false },
      policy: { pinnedChatsProtected: state.keepPinned, projectAndCustomGPTChatsProtected: state.keepProjects, ageBasis: 'last activity', cutoffComparison: 'strictly before' },
      note: 'Review metadata only. This file is not a backup of conversation contents and cannot restore deleted chats.',
      conversations: state.records.map((record) => ({
        id: record.id, title: record.title, updatedAt: record.updatedAt, archived: !!record.archived, pinned: typeof record.pinned === 'boolean' ? record.pinned : null,
        classification: record.classification, reason: record.reason, result: record.result || null,
        resultReason: record.resultReason || null,
      })),
      events: state.events.map((event) => ({ time: event.time, kind: event.kind, message: event.message })),
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = make('a');
    link.href = url;
    link.download = `project-keeper-review-${new Date().toISOString().slice(0, 10)}${isDemo ? '-sample' : ''}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function makeDemoState(minAgeDays = 30, includeArchived = false, keepPinned = true, keepProjects = true) {
    const now = Date.now();
    const daysAgo = (days) => new Date(now - days * DAY_MS).toISOString();
    const cutoffAt = daysAgo(minAgeDays);
    const ordinary = [
      ['Weekend dinner ideas', 45], ['Quick spreadsheet formula', 75],
      ['Packing list for a short trip', 110], ['Help choosing a book', 200],
      ['A better name for this playlist', 400], ['Thank-you note draft', 90],
      ['Coffee brewing notes', 180], ['One-off recipe conversion', 600],
      ['Old itinerary ideas', 48], ['Garden planning notes', 62], ['A short writing exercise', 130], ['Travel phrase practice', 420],
    ].map(([title, age], index) => ({
      id: `sample-chat-${index}`, title, updatedAt: daysAgo(age), archived: false, pinned: false,
      classification: age > minAgeDays ? 'eligible' : 'protected',
      reason: age > minAgeDays ? `Not pinned, no Project or GPT association, and last active more than ${minAgeDays} ${minAgeDays === 1 ? 'day' : 'days'} ago.`
        : `Recent activity: last active ${age} days ago, within this scan’s ${minAgeDays}-day protection window.`,
      result: null,
    }));
    const protectedRecords = [
      ['Website planning', 'Project association found.'], ['Research outline', 'Project association found.'],
      ['Conference presentation', 'Project association found.'], ['Notes from a custom GPT', 'GPT association found; kept conservatively.'],
    ].map(([title, reason], index) => ({ id: `sample-kept-${index}`, title, updatedAt: daysAgo(450 + index), archived: false, pinned: false,
      classification: keepProjects ? 'protected' : 'eligible', reason: keepProjects ? reason : 'Project / custom-GPT chats are allowed by this review, and this chat meets the age rule.', result: null }));
    protectedRecords.push(
      { id: 'sample-pinned', title: 'Keep: reference snippets', updatedAt: daysAgo(500), archived: false, pinned: true, classification: keepPinned ? 'protected' : 'eligible', reason: keepPinned ? 'Pinned chat; excluded by the keep-pinned rule.' : 'Pinned chats are allowed by this review, and this chat meets the age rule.', result: null },
      { id: 'sample-recent', title: 'Started last year, active yesterday', updatedAt: daysAgo(1), archived: false, pinned: false, classification: 'protected', reason: `Recent activity: last active yesterday. A chat’s creation date does not make it eligible.`, result: null },
    );
    if (includeArchived) ordinary.push({ id: 'sample-archived', title: 'Archived travel checklist', updatedAt: daysAgo(700), archived: true, pinned: false, classification: 'eligible', reason: `Not pinned, outside Projects, and last active more than ${minAgeDays} ${minAgeDays === 1 ? 'day' : 'days'} ago.`, result: null });
    const unknown = [
      { id: 'sample-unknown-pin', title: 'An older conversation', updatedAt: daysAgo(600), pinned: null, reason: 'Pinned status could not be verified. This chat cannot be selected while keep-pinned is enabled.' },
      { id: 'sample-unknown-date', title: 'Imported conversation notes', updatedAt: null, pinned: false, reason: 'Last activity is missing or invalid. This chat will be skipped.' },
    ].map((record) => ({ ...record, archived: false, classification: 'unverified', result: null }));
    if (!keepPinned) Object.assign(unknown[0], { classification: 'eligible', reason: 'Pinned status is not required by this review; the other required checks passed.' });
    const pendingRecords = ['Notes awaiting a check', 'An older draft to check', 'Another conversation to check'].map((title, index) => ({
      id: `sample-pending-${index}`, title, updatedAt: daysAgo(500), archived: false, pinned: false, classification: 'pending', reason: 'Waiting for verification.', result: null,
    }));
    let demoEligible = 0;
    const records = [...ordinary, ...protectedRecords, ...unknown, ...pendingRecords].map((record) => {
      if (record.classification !== 'eligible' || ++demoEligible <= 10) return record;
      return { ...record, classification: 'pending', reason: 'Waiting for the next sample batch of checks.' };
    });
    const eligibleCount = records.filter((record) => record.classification === 'eligible').length;
    const protectedCount = records.filter((record) => record.classification === 'protected').length;
    const pendingCount = records.filter((record) => record.classification === 'pending').length;
    return {
      version: VERSION, phase: 'ready', scanId: `sample-review-${now}-${minAgeDays}-${includeArchived}`, account: { label: 'Example personal account', email: 'alex@example.com', id: 'sample-account' },
      progress: { current: records.length, total: records.length, message: 'Sample review complete.' }, records,
      events: [
        { time: new Date(now - 5000).toISOString(), kind: 'info', message: `Sample scan started with a ${minAgeDays}-day last-activity window. No account was accessed.` },
        { time: new Date(now - 2000).toISOString(), kind: 'info', message: `${protectedCount} sample chats excluded by the review’s rules.` },
        { time: new Date(now - 1000).toISOString(), kind: 'warning', message: `${keepPinned ? 2 : 1} sample chats have unavailable required checks. ${pendingCount} more are still Pending.` },
        { time: new Date(now).toISOString(), kind: 'success', message: `Checked-chat review ready: ${eligibleCount} sample chats are available for selection.` },
      ], error: null, errorCode: null, retryAt: null, pause: null, pendingCount,
      inventoryComplete: true, deletionBatchLimit: 10, operationCompleted: false,
      reviewReason: pendingCount ? 'batch-ready' : 'complete', scanRetryAt: null, reviewExpiresAt: now + 30 * 60 * 1000,
      includeArchived, minAgeDays, cutoffAt, keepPinned, keepProjects, completedScan: true,
    };
  }

  $('scan-button').addEventListener('click', () => {
    const minAgeDays = Number($('minimum-age').value);
    const includeArchived = $('include-archived').checked;
    const keepPinned = $('keep-pinned').checked;
    const keepProjects = $('keep-projects').checked;
    if (!ageOptions.has(minAgeDays)) {
      actionError = 'Choose a last-activity window of 1, 2, 3, 4, 15, 30, 60, 90, 180, or 365 days before scanning.';
      render();
      return;
    }
    if (isDemo) {
      selected.clear();
      applyState(makeDemoState(minAgeDays, includeArchived, keepPinned, keepProjects));
      setTab('eligible');
      return;
    }
    if (!canInteract()) return;
    selected.clear();
    setTab('eligible');
    command('START_SCAN', { includeArchived, minAgeDays, keepPinned, keepProjects });
  });
  $('minimum-age').addEventListener('change', render);
  $('include-archived').addEventListener('change', render);
  $('keep-pinned').addEventListener('change', render);
  $('keep-projects').addEventListener('change', render);
  function reviewChecked() {
    if (canReviewChecked()) command('REVIEW_CHECKED', { scanId: state.scanId });
  }
  $('review-checked-button').addEventListener('click', reviewChecked);
  $('pause-review-checked-button').addEventListener('click', reviewChecked);
  function refreshCheckedReview() {
    if (!canRefreshReview()) return;
    selected.clear();
    if (isDemo) {
      applyState({ ...state, phase: 'ready', completedScan: true, operationCompleted: false,
        scanId: `sample-review-refreshed-${Date.now()}`, reviewReason: 'refreshed', reviewExpiresAt: Date.now() + 30 * 60 * 1000 });
      return;
    }
    command('REFRESH_REVIEW', { scanId: state.scanId });
  }
  $('refresh-review-button').addEventListener('click', refreshCheckedReview);
  $('dialog-refresh-review').addEventListener('click', () => {
    if (!canRefreshReview()) return;
    $('delete-dialog').close();
    refreshCheckedReview();
  });
  $('continue-scan-button').addEventListener('click', () => {
    if (!canContinue()) return;
    selected.clear();
    if (isDemo) {
      let newlyEligible = 0;
      const records = state.records.map((record) => record.classification === 'pending' && newlyEligible++ < 10 ? { ...record, classification: 'eligible', reason: 'Sample required checks completed successfully.' } : record);
      const pendingCount = records.filter((record) => record.classification === 'pending').length;
      applyState({ ...state, records, pendingCount, phase: 'ready', operationCompleted: false, scanId: `sample-review-continued-${Date.now()}`,
        reviewReason: pendingCount ? 'batch-ready' : 'complete', scanRetryAt: null, reviewExpiresAt: Date.now() + 30 * 60 * 1000 });
      return;
    }
    command('CONTINUE_SCAN', { scanId: state.scanId });
  });
  $('stop-button').addEventListener('click', () => command('CANCEL'));
  $('pause-stop-button').addEventListener('click', () => command('CANCEL'));
  $('resume-button').addEventListener('click', () => {
    if (canResume()) command('RESUME_SCAN', { scanId: state.scanId });
  });
  $('search-input').addEventListener('input', render);
  $('before-date').addEventListener('change', render);
  $('clear-filters').addEventListener('click', () => { $('search-input').value = ''; $('before-date').value = ''; render(); });
  $('select-visible').addEventListener('click', () => selectVisible(true));
  $('select-all-visible').addEventListener('change', (event) => selectVisible(event.target.checked));
  $('clear-selection').addEventListener('click', clearSelection);
  $('bottom-clear').addEventListener('click', clearSelection);
  $('review-delete-button').addEventListener('click', openConfirmation);
  $('confirmation-input').addEventListener('input', validateConfirmation);
  $('cancel-dialog').addEventListener('click', () => $('delete-dialog').close());
  $('delete-dialog').addEventListener('close', () => { confirmationSnapshot = null; });
  $('delete-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    validateConfirmation();
    if ($('confirm-delete').disabled || !confirmationSnapshot || isDemo) return;
    const snapshot = { ...confirmationSnapshot, ids: [...confirmationSnapshot.ids] };
    $('delete-dialog').close();
    await command('DELETE', { ids: snapshot.ids, scanId: snapshot.scanId, confirmation: snapshot.phrase });
  });
  $('export-button').addEventListener('click', exportReview);
  $('diagnostics-button').addEventListener('click', copyDiagnostics);
  for (const button of document.querySelectorAll('.review-tab')) {
    button.addEventListener('click', () => setTab(button.dataset.tab));
    button.addEventListener('keydown', (event) => {
      let index = tabs.indexOf(activeTab);
      if (event.key === 'ArrowRight') index = (index + 1) % tabs.length;
      else if (event.key === 'ArrowLeft') index = (index + tabs.length - 1) % tabs.length;
      else if (event.key === 'Home') index = 0;
      else if (event.key === 'End') index = tabs.length - 1;
      else return;
      event.preventDefault();
      setTab(tabs[index], true);
    });
  }
  document.querySelector('.brand').addEventListener('click', (event) => {
    // Keep the bound ChatGPT tab and in-memory selection when returning to the top.
    event.preventDefault();
    window.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
  window.addEventListener('beforeunload', (event) => {
    if (state.phase === 'deleting' || state.phase === 'stopping') {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  window.addEventListener('pagehide', () => {
    if (!isDemo && busyPhases.has(state.phase)) send('CANCEL').catch(() => {});
    disposed = true;
    clearTimeout(pollingTimer);
    clearTimeout(countdownTimer);
  });
  window.addEventListener('pageshow', (event) => { if (event.persisted) { disposed = false; refresh(); } });
  $('demo-banner').hidden = !isDemo;
  $('demo-link').hidden = isDemo;
  if (isDemo) {
    connected = true;
    applyState(makeDemoState());
  } else if (!Number.isSafeInteger(tabId) || tabId < 0) {
    connectionError = 'Open ChatGPT in a tab, sign in, then click the Project Keeper extension icon in that tab. This page needs that connection before it can scan.';
    render();
  } else {
    render();
    refresh();
  }
})();
