/* Pure safety policy. Deliberately conservative; no network or Chrome APIs. */
(function (root) {
  'use strict';
  const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  class SafetyError extends Error {
    constructor(message, code = 'SAFETY') { super(message); this.name = 'SafetyError'; this.code = code; }
  }
  const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const PROJECT_PATTERN = /^g-[A-Za-z0-9_-]{1,180}$/;
  function assertChatId(id) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new SafetyError('A conversation has an unexpected ID. Nothing was deleted.', 'SCHEMA');
    return id;
  }
  function chatId(record) {
    if (!isRecord(record)) throw new SafetyError('Unexpected conversation data.', 'SCHEMA');
    const id = record.id ?? record.conversation_id;
    assertChatId(id);
    if (record.id != null && record.conversation_id != null && record.id !== record.conversation_id) {
      throw new SafetyError('Conversation IDs disagree. This chat must be kept.', 'SCHEMA');
    }
    return id;
  }
  const ASSOCIATIONS = ['gizmo_id', 'gizmoId', 'conversation_template_id', 'conversationTemplateId',
    'project_id', 'projectId', 'parent_project_id', 'parentProjectId', 'project_ids', 'projectIds', 'project', 'gizmo'];
  const AUTHORITATIVE = ['gizmo_id', 'conversation_template_id', 'project_id'];
  const AGE_CHOICES = Object.freeze([1,2,3,4,15,30,60,90,180,365]);
  const DAY_MS = 24 * 60 * 60 * 1000;
  const PIN_FLAGS = ['is_starred','isStarred','is_pinned','isPinned','pinned','starred'];
  const PIN_TIMES = ['pinned_time','pinnedTime','pinned_at','pinnedAt','pin_time','pinTime'];
  const UPDATE_TIMES = ['update_time','updated_at','updatedAt'];
  const CREATE_TIMES = ['create_time','created_at','createdAt'];
  function isPinKey(key) {
    // Token matching avoids accidentally retaining message `mapping` data.
    const words = key.replace(/([a-z0-9])([A-Z])/g,'$1_$2').toLowerCase().split(/[^a-z0-9]+/);
    return words.some(word=>['pin','pinned','pinning','star','starred'].includes(word));
  }
  function pinState(record) {
    if (!isRecord(record)) return {kind:'unknown',reason:'Pin status is unavailable.'};
    if (record._historyPinned === true) return {kind:'pinned',reason:'A history entry identified this chat as pinned; it is kept.'};
    let malformed = false;
    for (const scope of [record,isRecord(record.metadata) ? record.metadata : null].filter(Boolean)) {
      for (const key of PIN_FLAGS) {
        if (!has(scope,key)) continue;
        if (scope[key] === true) return {kind:'pinned',reason:'Pinned chat; always kept.'};
        if (scope[key] !== false && scope[key] !== null) malformed = true;
      }
      for (const key of PIN_TIMES) {
        if (!has(scope,key)) continue;
        // A pin timestamp overrides a contradictory false flag. No truthiness.
        if (scope[key] !== null && scope[key] !== undefined) return {kind:'pinned',reason:'A pin marker is present; this chat is kept.'};
        if (scope[key] === undefined) malformed = true;
      }
      for (const key of Object.keys(scope)) {
        if (isPinKey(key) && !PIN_FLAGS.includes(key) && !PIN_TIMES.includes(key) && scope[key] !== null) malformed = true;
      }
    }
    if (malformed) return {kind:'unknown',reason:'Unrecognized pin metadata; kept for review.'};
    // These two native fields are supported by observed ChatGPT schemas.
    // Protective aliases above cannot substitute for this negative evidence.
    const explicit = has(record,'pinned_time') && record.pinned_time === null && has(record,'is_starred') && (record.is_starred === false || record.is_starred === null);
    return explicit ? {kind:'unpinned',reason:'Explicitly unpinned.'} : {kind:'unknown',reason:'Pin status could not be verified; this chat is kept.'};
  }
  function timestampMillis(value) {
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value <= 0) return null;
      const ms = value < 1e12 ? value * 1000 : value;
      return Number.isFinite(new Date(ms).valueOf()) ? ms : null;
    }
    // Deliberately reject locale dates, numeric strings, and timezone-free dates.
    if (typeof value !== 'string') return null;
    const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/i.exec(value);
    if (!parts) return null;
    const [,year,month,day,hour,minute,second,offsetHour,offsetMinute] = parts.map((part,index)=>index === 0 ? part : part === undefined ? undefined : Number(part));
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const daysInMonth = [31,leap ? 29 : 28,31,30,31,30,31,31,30,31,30,31];
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month-1] || hour > 23 || minute > 59 || second > 59 || (offsetHour !== undefined && (offsetHour > 23 || offsetMinute > 59))) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  function activityTime(record) {
    if (!isRecord(record)) return {kind:'unknown',reason:'Last-activity time is unavailable.'};
    const updates = UPDATE_TIMES.filter(key=>has(record,key));
    if (!updates.length) return {kind:'unknown',reason:'No last-activity time was provided; creation date alone is insufficient.'};
    // Creation is optional supporting evidence. An explicitly empty creation
    // field cannot invalidate a verified last-activity timestamp, but any
    // supplied nonempty creation value must still parse and participate.
    const keys = [...updates,...CREATE_TIMES.filter(key=>has(record,key) && record[key] !== null && record[key] !== undefined),...(has(record,'_historyLatestActivity') ? ['_historyLatestActivity'] : [])];
    const times = keys.map(key=>timestampMillis(record[key]));
    if (times.some(time=>time === null)) return {kind:'unknown',reason:'A conversation timestamp is missing or unrecognized; this chat is kept.'};
    const time = Math.max(...times);
    return {kind:'valid',time,iso:new Date(time).toISOString()};
  }
  function validateAgeDays(days) {
    if (!AGE_CHOICES.includes(days)) throw new SafetyError('Choose a minimum age of 1, 2, 3, 4, 15, 30, 60, 90, 180, or 365 days.','AGE_POLICY');
    return days;
  }
  function membership(record) {
    if (!isRecord(record)) return {kind:'unknown', reason:'Conversation metadata is unavailable.'};
    if (record._historyAssociated === true) return {kind:'associated',reason:'A history entry identified a Project or GPT association.'};
    let explicitNull = false;
    let malformed = false;
    for (const scope of [record, isRecord(record.metadata) ? record.metadata : null].filter(Boolean)) {
      for (const key of ASSOCIATIONS) {
        if (!has(scope,key)) continue;
        const value = scope[key];
        if (value === null) {
          if (scope === record && AUTHORITATIVE.includes(key)) explicitNull = true;
          continue;
        }
        // Empty strings, false, empty arrays, undefined, and unexpected types
        // are NOT equivalent to an affirmative null membership marker.
        if ((typeof value === 'string' && value.trim()) || isRecord(value) || (Array.isArray(value) && value.length)) {
          return {kind:'associated', reason:'Project or GPT association detected.'};
        }
        malformed = true;
      }
      for (const key of ['is_project', 'is_project_conversation', 'in_project']) {
        if (scope[key] === true) return {kind:'associated',reason:'Project membership flag detected.'};
        if (has(scope,key) && scope[key] !== false && scope[key] !== null) malformed = true;
      }
      // New project-looking fields fail closed instead of silently changing policy.
      for (const key of Object.keys(scope)) {
        if (/project/i.test(key) && !ASSOCIATIONS.includes(key) && !['is_project','is_project_conversation','in_project'].includes(key) && scope[key] != null) malformed = true;
      }
    }
    if (malformed) return {kind:'unknown', reason:'Unrecognized Project metadata; kept for review.'};
    return explicitNull ? {kind:'none',reason:'Explicitly unassociated.'} : {kind:'unknown',reason:'No explicit non-Project marker was provided.'};
  }
  function classifyConversation(list, detail, projectIds = new Set(), policy = null) {
    let id;
    try { id = chatId(list); } catch (error) { return {classification:'unverified',reason:error.message}; }
    const listPin = pinState(list);
    const detailPin = pinState(detail);
    const pinned = listPin.kind === 'pinned' || detailPin.kind === 'pinned' ? true : listPin.kind === 'unpinned' && detailPin.kind === 'unpinned' ? false : null;
    const listTime = activityTime(list);
    const detailTime = activityTime(detail);
    const knownTimes = [listTime,detailTime].filter(t=>t.kind === 'valid').map(t=>t.time);
    const updatedAt = knownTimes.length ? new Date(Math.max(...knownTimes)).toISOString() : null;
    const result = (classification,reason) => ({classification,reason,pinned,updatedAt});
    // Omitted protection options retain the checked defaults. Only an explicit
    // false in a valid frozen policy can allow the corresponding category.
    const keepPinned = policy?.keepPinned !== false;
    const keepProjects = policy?.keepProjects !== false;
    const validPolicy = isRecord(policy) && AGE_CHOICES.includes(policy.minAgeDays) && timestampMillis(policy.cutoffAt) !== null
      && ['keepPinned','keepProjects','includeArchived'].every(key=>!has(policy,key) || typeof policy[key] === 'boolean');
    if (keepProjects && projectIds.has(id)) return result('protected','Listed inside a Project; excluded by your rules.');
    if (keepPinned && pinned === true) return result('protected','Pinned chat; excluded by your rules.');
    const listMembership = membership(list);
    const detailMembership = membership(detail);
    if (keepProjects && (listMembership.kind === 'associated' || detailMembership.kind === 'associated')) {
      return result('protected','Project or GPT association detected; excluded by your rules.');
    }
    try {
      if (chatId(detail) !== id) return result('unverified','Conversation IDs do not match.');
    } catch { return result('unverified','Conversation details could not be verified.'); }
    if (detail.is_visible === false || list.is_visible === false) return result('protected','This chat is already hidden or deleted.');
    if (validPolicy && policy.includeArchived !== true && (list.is_archived === true || detail.is_archived === true)) return result('protected','Archived chat; excluded by your archived-chat rule.');
    // Positive recency alone is sufficient to exclude a chat. Unknown pin or
    // membership data must not obscure a conclusive age exclusion.
    if (validPolicy && knownTimes.some(time=>time >= timestampMillis(policy.cutoffAt))) return result('protected',`Last activity is not older than ${policy.minAgeDays} ${policy.minAgeDays === 1 ? 'day' : 'days'}; excluded by your age rule.`);
    if (list._historyConflict === true || detail._historyConflict === true) return result('unverified','Conflicting history entries were returned; this chat is kept.');
    if (keepProjects && (listMembership.kind !== 'none' || detailMembership.kind !== 'none')) {
      return result('unverified',listMembership.kind !== 'none' ? listMembership.reason : detailMembership.reason);
    }
    if (keepPinned && (listPin.kind !== 'unpinned' || detailPin.kind !== 'unpinned')) return result('unverified',listPin.kind !== 'unpinned' ? listPin.reason : detailPin.reason);
    if (!validPolicy) return result('unverified','The reviewed rules are unavailable or invalid. Run a new scan.');
    if (listTime.kind !== 'valid' || detailTime.kind !== 'valid') return result('unverified',listTime.kind !== 'valid' ? listTime.reason : detailTime.reason);
    const requirements=[keepPinned ? 'Verified unpinned' : 'Pinned chats allowed',keepProjects ? 'outside Projects/GPTs' : 'Project/GPT chats allowed',`last active more than ${policy.minAgeDays} ${policy.minAgeDays === 1 ? 'day' : 'days'} ago`];
    return result('eligible',`${requirements.join('; ')}.`);
  }
  function classifyInventoryConversation(list, projectIds = new Set(), policy = null) {
    // Review classification uses one inventory observation, not two independent
    // responses. Reuse the strict rule checks without inventing missing fields.
    // Actual deletion must still call classifyConversation(list, freshDetail,
    // projectIds, policy) after fetching the selected chat's current details.
    const classification = classifyConversation(list,list,projectIds,policy);
    if (classification.classification !== 'eligible') return classification;
    return {...classification,reason:'Matches the selected rules in the loaded chat list. Current details will be checked before deletion.'};
  }
  function normalizeListPage(data, expectedOffset, limit) {
    if (!isRecord(data) || !Array.isArray(data.items)) throw new SafetyError('ChatGPT returned an unfamiliar conversation list. Scan stopped.', 'SCHEMA');
    if (data.has_missing_conversations === true) throw new SafetyError('ChatGPT reports missing conversations. Refresh ChatGPT and scan again.', 'INCOMPLETE');
    if (has(data,'offset') && data.offset !== expectedOffset) throw new SafetyError('Conversation pagination changed. Scan stopped.', 'INCOMPLETE');
    if (data.items.length > limit) throw new SafetyError('Conversation page exceeded the requested size.', 'SCHEMA');
    // History totals are advisory. They may change, disappear, or describe a
    // different subset than this page. Only a valid empty offset page ends the
    // walk; neither a short page nor reaching a reported count proves completion.
    const total = Number.isSafeInteger(data.total) && data.total >= 0 ? data.total : null;
    return {items:data.items,total,done:data.items.length === 0};
  }
  function normalizeCursorPage(data, label = 'Project') {
    if (!isRecord(data) || !Array.isArray(data.items)) throw new SafetyError(`${label} data could not be verified. Scan stopped.`, 'SCHEMA');
    if (!has(data,'cursor') && !has(data,'next_cursor')) throw new SafetyError(`${label} pagination is unrecognized. Scan stopped.`, 'SCHEMA');
    if (has(data,'cursor') && has(data,'next_cursor') && data.cursor !== data.next_cursor) throw new SafetyError(`${label} cursors disagree.`, 'SCHEMA');
    const cursor = has(data,'cursor') ? data.cursor : data.next_cursor;
    if (cursor !== null && !(typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 4096) && !(Number.isSafeInteger(cursor) && cursor >= 0)) throw new SafetyError(`${label} cursor is unrecognized.`, 'SCHEMA');
    if (cursor !== null && data.items.length === 0) throw new SafetyError(`${label} page is incomplete.`, 'INCOMPLETE');
    return {items:data.items,cursor,done:cursor === null};
  }
  function normalizeProject(item) {
    const info = item?.gizmo?.gizmo;
    if (!isRecord(info) || typeof info.id !== 'string' || !PROJECT_PATTERN.test(info.id)) throw new SafetyError('Project information has changed. Scan stopped.', 'SCHEMA');
    return {id:info.id,name:typeof info.display?.name === 'string' ? info.display.name.slice(0,300) : 'Project'};
  }
  function resolveAccount(data, cookie) {
    if (!isRecord(data?.accounts)) throw new SafetyError('Could not verify your ChatGPT account or workspace.', 'ACCOUNT');
    let entry;
    let key;
    if (cookie) {
      key = cookie;
      entry = data.accounts[cookie];
      if (!isRecord(entry)) throw new SafetyError('The active workspace could not be matched. Refresh ChatGPT and reopen the extension.', 'ACCOUNT');
    } else {
      const candidates = Object.entries(data.accounts).filter(([,value]) => isRecord(value?.account) && value.account.is_deactivated !== true && typeof value.account.account_id === 'string' && value.account.account_id);
      // No cookie + multiple accounts is ambiguous, even if one is named default.
      if (candidates.length !== 1) throw new SafetyError('Your current workspace is ambiguous. Open the intended workspace in ChatGPT, refresh it, and try again.', 'ACCOUNT');
      [key,entry] = candidates[0];
    }
    const account = entry.account;
    if (!isRecord(account) || typeof account.account_id !== 'string' || !/^[A-Za-z0-9_-]{8,160}$/.test(account.account_id) || account.is_deactivated === true) throw new SafetyError('The selected account is unavailable or could not be verified.', 'ACCOUNT');
    const label = typeof account.name === 'string' && account.name.trim() ? account.name.slice(0,200) : account.structure === 'personal' ? 'Personal workspace' : 'ChatGPT workspace';
    return {id:account.account_id,label,key};
  }
  function toRecord(raw, classification, reason, archived = false) {
    const pin = pinState(raw);
    const activity = activityTime(raw);
    return {id:chatId(raw),title:typeof raw.title === 'string' ? raw.title.slice(0,1000) : 'Untitled chat',
      updatedAt:activity.kind === 'valid' ? activity.iso : null,pinned:pin.kind === 'pinned' ? true : pin.kind === 'unpinned' ? false : null,archived:raw.is_archived === true || archived,
      classification,reason,result:null};
  }
  function metadataOnly(raw) {
    const result = {};
    for (const key of ['id','conversation_id','title',...UPDATE_TIMES,...CREATE_TIMES,'is_archived','is_visible',...ASSOCIATIONS,...PIN_FLAGS,...PIN_TIMES,'is_project','is_project_conversation','in_project','_historyConflict','_historyPinned','_historyAssociated','_historyLatestActivity']) {
      if (has(raw,key)) result[key] = raw[key];
    }
    // Retain unknown project keys so the policy also blocks future fields.
    for (const key of Object.keys(raw)) if (/project/i.test(key) || isPinKey(key)) result[key] = raw[key];
    if (isRecord(raw.metadata)) {
      result.metadata = {};
      for (const key of Object.keys(raw.metadata)) if (ASSOCIATIONS.includes(key) || /project/i.test(key) || isPinKey(key)) result.metadata[key] = raw.metadata[key];
    }
    return result;
  }
  function equalMetadata(a,b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    return ak.length === bk.length && ak.every((key,index)=>key === bk[index] && equalMetadata(a[key],b[key]));
  }
  function mergeHistoryRecords(first,next) {
    const id = chatId(first);
    if (chatId(next) !== id) throw new SafetyError('History entries have different conversation IDs.','SCHEMA');
    const left = metadataOnly(first);
    const right = metadataOnly(next);
    // IDs have already been checked above. Aliases for that same ID and title
    // changes do not change any deletion rule and must not create a conflict.
    const native = value => Object.fromEntries(Object.entries(value).filter(([key])=>!key.startsWith('_history') && !['id','conversation_id','title'].includes(key)));
    const merged = {...left};
    const conflict = first._historyConflict === true || next._historyConflict === true || !equalMetadata(native(left),native(right));
    if (conflict) merged._historyConflict = true;
    // Positive protection from any observation is sticky. A later null/false
    // value must never erase a pin or association seen on an overlapping page.
    if (pinState(first).kind === 'pinned' || pinState(next).kind === 'pinned') merged._historyPinned = true;
    if (membership(first).kind === 'associated' || membership(next).kind === 'associated') merged._historyAssociated = true;
    const activity = [activityTime(first),activityTime(next)].filter(t=>t.kind === 'valid').map(t=>t.time);
    for (const record of [first,next]) {
      const seenTime = timestampMillis(record._historyLatestActivity);
      if (seenTime !== null) activity.push(seenTime);
    }
    if (conflict && activity.length) merged._historyLatestActivity = Math.max(...activity);
    if (first.is_archived === true || next.is_archived === true) merged.is_archived = true;
    return merged;
  }
  const exported = {SafetyError,isRecord,assertChatId,chatId,membership,pinState,timestampMillis,activityTime,validateAgeDays,AGE_CHOICES,DAY_MS,classifyConversation,classifyInventoryConversation,normalizeListPage,normalizeCursorPage,normalizeProject,resolveAccount,toRecord,metadataOnly,mergeHistoryRecords};
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  root.ProjectKeeperSafety = exported;
})(globalThis);
