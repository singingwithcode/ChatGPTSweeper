/* Private ChatGPT website adapter. No official public history API exists here. */
(function (root) {
  'use strict';
  const S = root.ProjectKeeperSafety || (typeof require === 'function' && require('./safety.js'));
  class ApiError extends Error {
    constructor(message, code = 'NETWORK', status = 0) { super(message); this.name = 'ApiError'; this.code = code; this.status = status; }
  }
  function retryAfterTime(value,now=Date.now()) {
    if (typeof value!=='string' || !value.trim()) return 0;
    const header=value.trim();
    const numeric=/^\d+(?:\.\d+)?$/.test(header);
    const time=numeric ? now+Number(header)*1000 : Date.parse(header);
    return Number.isFinite(time) && time>now && time<=8640000000000000 ? time : 0;
  }
  function abortError() { const e = new Error('Stopped by you.'); e.name = 'AbortError'; return e; }
  function delay(ms, signal) {
    return new Promise((resolve,reject) => {
      if (signal?.aborted) return reject(abortError());
      const timer = setTimeout(done,ms);
      function done() { signal?.removeEventListener('abort',stop); resolve(); }
      function stop() { clearTimeout(timer); signal?.removeEventListener('abort',stop); reject(abortError()); }
      signal?.addEventListener('abort',stop,{once:true});
    });
  }
  class ChatGPTApi {
    constructor(options = {}) {
      this.fetchImpl = options.fetchImpl || root.fetch.bind(root);
      this.getCookie = options.getCookie || (() => root.document.cookie);
      this.getOrigin = options.getOrigin || (() => root.location.origin);
      this.pause = options.delay || delay;
      this.traffic = options.traffic || null;
      this.now = options.now || (()=>Date.now());
      this.onScanPause = null;
      this.blockedUntil = 0;
      this.timeout = options.timeout || 30000;
      this.token = null;
      this.context = null;
      this.historyChanged = false;
      this.projectRequests = null;
      this.maxPages = 1000;
      this.maxChats = 50000;
    }
    workspaceCookie() {
      const matches = this.getCookie().split(';').map(v => v.trim()).filter(v => v.startsWith('_account='));
      if (matches.length > 1) throw new ApiError('The workspace cookie is ambiguous. Refresh ChatGPT first.','ACCOUNT');
      try { return matches.length ? decodeURIComponent(matches[0].slice('_account='.length)) : ''; }
      catch { throw new ApiError('The active workspace could not be read.','ACCOUNT'); }
    }
    assertContext() {
      if (this.getOrigin() !== 'https://chatgpt.com') throw new ApiError('Open a signed-in tab at https://chatgpt.com first.','ACCOUNT');
      if (!this.context || this.workspaceCookie() !== this.context.cookie) throw new ApiError('The active workspace changed. Scan again in the intended workspace.','ACCOUNT');
    }
    validateRequest(path, {method = 'GET', body, signal, authenticated = true, scoped = true} = {}) {
      const url = new URL(path,'https://chatgpt.com');
      const allowedGet = url.pathname === '/api/auth/session' || url.pathname === '/backend-api/accounts/check/v4-2023-04-27' || url.pathname === '/backend-api/conversations' || url.pathname === '/backend-api/gizmos/snorlax/sidebar' || /^\/backend-api\/gizmos\/g-[A-Za-z0-9_-]+\/conversations$/.test(url.pathname) || /^\/backend-api\/conversation\/[0-9a-f-]+$/i.test(url.pathname);
      const allowedPatch = /^\/backend-api\/conversation\/[0-9a-f-]+$/i.test(url.pathname) && body?.is_visible === false && Object.keys(body).length === 1;
      if (url.origin !== 'https://chatgpt.com' || this.getOrigin() !== url.origin || !((method === 'GET' && allowedGet) || (method === 'PATCH' && allowedPatch))) throw new ApiError('This request is outside the extension’s allowed operations.','SAFETY');
      if (scoped) this.assertContext();
      if (signal?.aborted) throw abortError();
      if (authenticated && !this.token) throw new ApiError('Sign in to ChatGPT, then reopen the extension.','AUTH');
      return url;
    }
    async request(path,options={}) {
      const method=options.method || 'GET';
      const signal=options.signal;
      this.validateRequest(path,options);
      for (;;) {
        try {
          if (!this.traffic || typeof this.traffic.beforeRequest!=='function' || typeof this.traffic.recordRateLimit!=='function') throw new ApiError('The request guard is unavailable. Reload the extension and refresh ChatGPT. No request was sent.','TRAFFIC_GUARD');
          if (this.blockedUntil>this.now()) {
            const error=new ApiError('ChatGPT limited requests. The saved cooldown is still active. Nothing resumes automatically.','RATE_LIMIT',429);
            error.retryAt=this.blockedUntil;
            throw error;
          }
          await this.traffic.beforeRequest({signal});
          // Pacing can take time. Identity, origin, cancellation and token
          // checks run again immediately before any fetch begins.
          this.validateRequest(path,options);
          return await this.performRequest(path,options);
        } catch(error) {
          if (error && typeof error==='object' && typeof error.requestSent!=='boolean') error.requestSent=false;
          if (method==='GET' && ['RATE_LIMIT','REQUEST_BUDGET'].includes(error.code) && typeof this.onScanPause==='function') {
            // The engine waits for an explicit Resume action. It rejects this
            // hook during deletion, so a mutation run never retries itself.
            await this.onScanPause(error,signal);
            this.validateRequest(path,options);
            continue;
          }
          throw error;
        }
      }
    }
    async performRequest(path, {method = 'GET', body, signal, authenticated = true, scoped = true, beforeSubmit} = {}) {
      const url=this.validateRequest(path,{method,body,signal,authenticated,scoped});
      const controller = new AbortController();
      let timedOut = false;
      let submitted = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); },this.timeout);
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort',onAbort,{once:true});
      const headers = {Accept:'application/json'};
      if (authenticated) {
        headers.Authorization = `Bearer ${this.token}`;
      }
      if (scoped) headers['ChatGPT-Account-ID'] = this.context.id;
      if (body) headers['Content-Type'] = 'application/json';
      try {
        // Pacing has already finished. Mark a mutation in flight only at this
        // boundary, so Stop can still cancel a PATCH waiting for permission.
        if (typeof beforeSubmit==='function') beforeSubmit();
        if (signal?.aborted) throw abortError();
        submitted=true;
        const response = await this.fetchImpl(url.href,{method,headers,credentials:'same-origin',mode:'same-origin',cache:'no-store',redirect:'error',signal:controller.signal,...(body ? {body:JSON.stringify(body)} : {})});
        if (!response.ok) {
          const status = response.status;
          if (status === 401 || status === 403) throw new ApiError('ChatGPT blocked the request or your session expired. Refresh ChatGPT and scan again.','AUTH',status);
          if (status === 429) {
            // Persist before returning control. A new tab or page reload must
            // not forget the block, including one received during a PATCH.
            const serverRetryAt=retryAfterTime(response.headers.get('retry-after'),this.now());
            this.blockedUntil=Math.max(this.blockedUntil,this.now()+60*60*1000,serverRetryAt);
            let limit;
            try { limit=await this.traffic.recordRateLimit(this.blockedUntil); }
            catch { throw new ApiError('ChatGPT limited requests, but the cooldown could not be saved. Disable Project Keeper and refresh ChatGPT. No retry was attempted.','TRAFFIC_GUARD',status); }
            if (!Number.isFinite(limit?.retryAt) || limit.retryAt<this.blockedUntil) throw new ApiError('The request cooldown could not be verified. Disable Project Keeper and refresh ChatGPT. No retry was attempted.','TRAFFIC_GUARD',status);
            this.blockedUntil=limit.retryAt;
            const error=new ApiError('ChatGPT is limiting requests (HTTP 429). Project Keeper has stopped requests and saved a cooldown. No retry happens automatically. If normal messaging is affected, disable the extension and refresh ChatGPT.','RATE_LIMIT',status);
            error.retryAt=this.blockedUntil;
            throw error;
          }
          if (status === 404 && method === 'GET') throw new ApiError('This conversation or endpoint is unavailable.','NOT_FOUND',status);
          throw new ApiError(`ChatGPT returned an error (${status}). The operation stopped.`,method === 'PATCH' ? 'MUTATION_UNKNOWN' : 'HTTP',status);
        }
        if (scoped) this.assertContext();
        if (response.status === 204 && method === 'PATCH') return {success:true};
        const type = response.headers.get('content-type') || '';
        if (!type.includes('application/json')) throw new ApiError('ChatGPT returned an unexpected response. The operation stopped.',method === 'PATCH' ? 'MUTATION_UNKNOWN' : 'SCHEMA');
        let data;
        try { data = await response.json(); }
        catch { throw new ApiError('ChatGPT returned unreadable data. The operation stopped.',method === 'PATCH' ? 'MUTATION_UNKNOWN' : 'SCHEMA'); }
        if (!S.isRecord(data)) throw new ApiError('ChatGPT returned an unfamiliar response.',method === 'PATCH' ? 'MUTATION_UNKNOWN' : 'SCHEMA');
        return data;
      } catch (error) {
        if (!submitted || error instanceof ApiError || error instanceof S.SafetyError) {
          if (error && typeof error==='object') error.requestSent=submitted;
          throw error;
        }
        let failure;
        if (method === 'PATCH') failure=new ApiError('The deletion response was interrupted. Its outcome is unknown; no retry was attempted. Refresh ChatGPT and rescan.','MUTATION_UNKNOWN');
        else if (signal?.aborted) failure=abortError();
        else failure=new ApiError(timedOut ? 'ChatGPT took too long to respond. Please scan again later.' : 'Could not reach ChatGPT. Check the original tab and scan again.','NETWORK');
        failure.requestSent=true;
        throw failure;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort',onAbort);
      }
    }
    async session(signal) {
      const data = await this.request('/api/auth/session',{authenticated:false,scoped:false,signal});
      if (typeof data.accessToken !== 'string' || !data.accessToken || typeof data.user?.id !== 'string' || !data.user.id) throw new ApiError('Sign in to ChatGPT before scanning.','AUTH');
      return data;
    }
    async connect({signal} = {}) {
      this.token = null;
      this.context = null;
      this.historyChanged = false;
      this.projectRequests = null;
      if (this.getOrigin() !== 'https://chatgpt.com') throw new ApiError('Please open https://chatgpt.com and sign in.','ACCOUNT');
      const cookie = this.workspaceCookie();
      const session = await this.session(signal);
      this.token = session.accessToken;
      const data = await this.request('/backend-api/accounts/check/v4-2023-04-27',{scoped:false,signal});
      if (cookie !== this.workspaceCookie()) throw new ApiError('The workspace changed while connecting. Scan again.','ACCOUNT');
      const account = S.resolveAccount(data,cookie);
      this.context = {...account,cookie,userId:session.user.id,email:typeof session.user.email === 'string' ? session.user.email.slice(0,250) : ''};
      return this.publicAccount();
    }
    publicAccount() { return this.context ? {id:this.context.id,label:this.context.label,email:this.context.email} : null; }
    async checkIdentity({signal} = {}) {
      this.assertContext();
      const session = await this.session(signal);
      this.assertContext();
      if (session.user.id !== this.context.userId) throw new ApiError('The signed-in user changed. Scan again.','ACCOUNT');
      this.token = session.accessToken;
    }
    async listConversations({archived = false,onProgress = () => {},signal} = {}) {
      const records = new Map();
      let offset = 0;
      let previousTotal;
      let pagesWithoutNewIds = 0;
      for (let page = 0; page < this.maxPages; page++) {
        const data = await this.request(`/backend-api/conversations?offset=${offset}&limit=100&order=updated&is_archived=${archived ? 'true':'false'}`,{signal});
        const parsed = S.normalizeListPage(data,offset,100);
        if (page > 0 && parsed.total !== previousTotal) this.historyChanged = true;
        if (parsed.total !== null && (offset + parsed.items.length > parsed.total || (parsed.done && offset < parsed.total))) this.historyChanged = true;
        previousTotal = parsed.total;
        let newIds = 0;
        for (const raw of parsed.items) {
          const id = S.chatId(raw);
          if (raw.is_archived != null && raw.is_archived !== archived) throw new S.SafetyError('Archived-chat filtering could not be verified. Scan stopped.','SCHEMA');
          const incoming = {...S.metadataOnly(raw),_archivedScan:archived};
          if (records.has(id)) {
            records.set(id,{...S.mergeHistoryRecords(records.get(id),incoming),_archivedScan:archived});
            this.historyChanged = true;
          } else {
            records.set(id,incoming);
            newIds++;
          }
        }
        onProgress({current:records.size,total:0,message:`Reading ${archived ? 'archived ':''}history: ${records.size} unique chats found…`});
        if (records.size > this.maxChats) throw new S.SafetyError('The account exceeds this version’s scan limit. Nothing was deleted.','INCOMPLETE');
        if (parsed.done) return [...records.values()];
        pagesWithoutNewIds = newIds === 0 ? pagesWithoutNewIds + 1 : 0;
        if (pagesWithoutNewIds >= 2) throw new S.SafetyError('ChatGPT returned two history pages with no new chats. The scan stopped to avoid a pagination loop; nothing was deleted.','INCOMPLETE');
        // Offsets count raw items, including duplicates, not displayed rows.
        offset += parsed.items.length;
      }
      throw new S.SafetyError('Conversation pagination did not finish. Nothing was deleted.','INCOMPLETE');
    }
    async requestCapacity(minimumRemaining = 0) {
      if (!Number.isInteger(minimumRemaining) || minimumRemaining < 0 || minimumRemaining > 120) throw new ApiError('The requested allowance could not be verified. No further request was sent.','TRAFFIC_GUARD');
      if (typeof this.traffic?.status !== 'function') throw new ApiError('The extension request allowance could not be checked. No further request was sent.','TRAFFIC_GUARD');
      const status = await this.traffic.status(minimumRemaining);
      if (!status || typeof status.allowed !== 'boolean' || !Number.isInteger(status.remaining) || status.remaining < 0 || status.remaining > 120
        || !Number.isFinite(status.retryAt) || status.retryAt < 0 || !Number.isFinite(status.nextWindowSlotAt) || status.nextWindowSlotAt < 0
        || !Number.isFinite(status.capacityRetryAt) || status.capacityRetryAt < 0) {
        throw new ApiError('The extension request allowance returned invalid data. No further request was sent.','TRAFFIC_GUARD');
      }
      return {...status,projectRequests:this.projectRequests};
    }
    async cursorPages(path,initialCursor,onProgress,signal,onPageRequest) {
      const items = [];
      const seenCursors = new Set();
      let cursor = initialCursor;
      for (let page = 0; page < this.maxPages; page++) {
        const url = new URL(path,'https://chatgpt.com');
        if (cursor !== null) url.searchParams.set('cursor',String(cursor));
        const data = await this.request(url.pathname+url.search,{signal});
        onPageRequest?.();
        const parsed = S.normalizeCursorPage(data,'Project');
        items.push(...parsed.items);
        onProgress?.(items.length);
        if (items.length > this.maxChats) throw new S.SafetyError('Project scan exceeded its item limit. Nothing was deleted.','INCOMPLETE');
        if (parsed.done) return items;
        const key = String(parsed.cursor);
        if (seenCursors.has(key) || key === String(cursor)) throw new S.SafetyError('Project pagination repeated a cursor. Nothing was deleted.','INCOMPLETE');
        seenCursors.add(key);
        cursor = parsed.cursor;
      }
      throw new S.SafetyError('Project pagination did not finish. Nothing was deleted.','INCOMPLETE');
    }
    async listProjectConversations({onProgress = () => {},signal} = {}) {
      let projectRequests = 0;
      const countRequest = () => { projectRequests++; };
      const items = await this.cursorPages('/backend-api/gizmos/snorlax/sidebar?conversations_per_gizmo=0',null,undefined,signal,countRequest);
      const projects = items.map(S.normalizeProject);
      if (new Set(projects.map(p=>p.id)).size !== projects.length) throw new S.SafetyError('The Project list repeated a Project. Scan stopped.','INCOMPLETE');
      const ids = new Set();
      const records = [];
      let index = 0;
      for (const project of projects) {
        onProgress({current:index,total:projects.length,message:`Protecting Project: ${project.name}`});
        const conversations = await this.cursorPages(`/backend-api/gizmos/${encodeURIComponent(project.id)}/conversations?limit=50`,0,undefined,signal,countRequest);
        const perProject = new Set();
        for (const raw of conversations) {
          const id = S.chatId(raw);
          if (perProject.has(id)) throw new S.SafetyError('A Project conversation page repeated an item. Scan stopped.','INCOMPLETE');
          perProject.add(id);
          if (!ids.has(id)) records.push({...S.metadataOnly(raw),projectId:project.id,projectName:project.name});
          ids.add(id);
        }
        index++;
      }
      this.projectRequests = projectRequests;
      return {ids,records};
    }
    async getConversation(id,{signal} = {}) {
      S.assertChatId(id);
      const data = await this.request(`/backend-api/conversation/${id}`,{signal});
      // Drop message mapping immediately. The engine never receives chat bodies.
      return S.metadataOnly(data);
    }
    async deleteConversation(id,{signal,beforeSubmit} = {}) {
      S.assertChatId(id);
      const data = await this.request(`/backend-api/conversation/${id}`,{method:'PATCH',body:{is_visible:false},signal,beforeSubmit});
      if (data.success !== true && data.is_visible !== false) throw new ApiError('ChatGPT did not explicitly confirm this deletion. No retry was attempted. Refresh ChatGPT and rescan.','MUTATION_UNKNOWN');
      return true;
    }
  }
  const exported = {ChatGPTApi,ApiError,delay,abortError,retryAfterTime};
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  root.ProjectKeeperApi = exported;
})(globalThis);
