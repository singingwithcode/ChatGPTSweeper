/* Workflow controller. Only reviewed, reverified individual IDs may be deleted. */
(function (root) {
  'use strict';
  const S = root.ProjectKeeperSafety || (typeof require === 'function' && require('./safety.js'));
  const A = root.ProjectKeeperApi || (typeof require === 'function' && require('./api.js'));
  const DELETION_BATCH_LIMIT = 10;
  const BUSY = new Set(['scanning','paused','deleting','stopping']);
  const initialState = () => ({version:'1.3.0',phase:'idle',scanId:null,account:null,progress:{current:0,total:0,message:'Ready when you are.'},records:[],events:[],error:null,errorCode:null,retryAt:null,pause:null,deletionBatchLimit:DELETION_BATCH_LIMIT,pendingCount:0,inventoryComplete:false,operationCompleted:false,historyNotice:null,includeArchived:false,keepPinned:true,keepProjects:true,minAgeDays:30,cutoffAt:null,completedScan:false});
  class KeeperEngine {
    constructor({api,withLock,now = () => Date.now(),delay = A.delay,randomId = () => root.crypto.randomUUID()} = {}) {
      this.api = api;
      this.withLock = withLock || (async callback => callback());
      this.now = now;
      this.delay = delay;
      this.randomId = randomId;
      this.state = initialState();
      this.raw = new Map();
      this.projectIds = new Set();
      this.scanTime = 0;
      this.policy = null;
      this.job = Promise.resolve();
      this.controller = null;
      this.cancelled = false;
      this.mutating = false;
      this.pendingScanPause = null;
      this.finishRequested = false;
      this.reviewQueue = [];
      this.reviewCursor = 0;
      this.recordsById = new Map();
      this.api.onScanPause = (error,signal) => this.pauseScan(error,signal);
    }
    event(kind,message) {
      this.state.events.push({time:new Date(this.now()).toISOString(),kind,message});
      if (this.state.events.length > 2000) this.state.events.shift();
    }
    progress(data) { this.state.progress = {...this.state.progress,...data}; }
    assertIdle() { if (BUSY.has(this.state.phase)) throw new S.SafetyError('An operation is already running. Stop it before starting another.','BUSY'); }
    checkCancelled() { if (this.cancelled || this.controller?.signal.aborted) throw A.abortError(); }
    assertCooldownEnded() {
      const now = this.now();
      if (!Number.isFinite(now)) throw new S.SafetyError('The device clock could not be verified.','AGE_POLICY');
      if (Number.isFinite(this.state.retryAt) && now < this.state.retryAt) {
        const error = new A.ApiError('The saved request waiting period has not ended. No request was sent. Wait before continuing or deleting.',this.state.errorCode || 'COOLDOWN');
        error.retryAt = this.state.retryAt;
        throw error;
      }
    }
    assertCachedInventory() {
      if (!this.state.inventoryComplete || !this.state.account?.id || !this.policy || !Object.isFrozen(this.policy) || typeof this.policy.keepPinned !== 'boolean' || typeof this.policy.keepProjects !== 'boolean' || typeof this.policy.includeArchived !== 'boolean') throw new S.SafetyError('The saved inventory or review rules are unavailable. Start a new scan.','STALE');
      S.validateAgeDays(this.policy.minAgeDays);
      if (S.timestampMillis(this.policy.cutoffAt) === null || typeof this.api.token !== 'string' || !this.api.token || this.api.publicAccount()?.id !== this.state.account.id) throw new S.SafetyError('The saved account or review rules could not be verified. Start a new scan.','STALE');
      this.api.assertContext();
    }
    pauseScan(error,signal) {
      // The API may offer to pause a read, but reads made during deletion must
      // stop that batch. A deletion approval is never retained for a resume.
      if (this.state.phase !== 'scanning') throw error;
      this.checkCancelled();
      if (signal?.aborted) throw A.abortError();
      const until = Number.isFinite(error.retryAt) ? error.retryAt : this.now();
      this.state.phase = 'paused';
      this.state.completedScan = false;
      this.state.pause = {code:error.code,until,message:error.message};
      this.state.errorCode = error.code || null;
      this.state.retryAt = until;
      const message = 'Scan paused. No automatic retry. After the waiting period, choose Resume scan to continue from this point.';
      this.progress({message});
      this.event('info',`${error.message} ${message}`);
      return new Promise((resolve,reject) => {
        let settled = false;
        const finish = (failure) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort',onAbort);
          if (this.pendingScanPause === pending) this.pendingScanPause = null;
          if (failure) reject(failure);
          else resolve();
        };
        const onAbort = () => finish(A.abortError());
        const pending = {resolve:() => finish(),reject:failure => finish(failure)};
        this.pendingScanPause = pending;
        signal?.addEventListener('abort',onAbort,{once:true});
        if (signal?.aborted) onAbort();
      });
    }
    resumeScan() {
      if (this.state.phase !== 'paused' || !this.pendingScanPause || !this.state.pause) throw new S.SafetyError('There is no paused scan to resume.','PAUSE_STATE');
      this.checkCancelled();
      const time = this.now();
      if (!Number.isFinite(time) || !Number.isFinite(this.state.pause.until) || time < this.state.pause.until) throw new S.SafetyError('The waiting period has not ended. No request was retried.','COOLDOWN');
      const pending = this.pendingScanPause;
      this.state.phase = 'scanning';
      this.state.pause = null;
      this.state.errorCode = null;
      this.state.retryAt = null;
      this.progress({message:'Resuming the read-only scan from its saved position…'});
      this.event('info','You resumed the read-only scan. Continuing from the paused request.');
      pending.resolve();
      return this.state;
    }
    startScan({includeArchived = false,minAgeDays = 30,keepPinned = true,keepProjects = true} = {}) {
      this.assertIdle();
      if (typeof includeArchived !== 'boolean') throw new S.SafetyError('Choose whether to include archived chats.');
      if (typeof keepPinned !== 'boolean' || typeof keepProjects !== 'boolean') throw new S.SafetyError('Choose whether to exclude pinned chats and Project/GPT chats.','RULES');
      S.validateAgeDays(minAgeDays);
      const startedAt = this.now();
      if (!Number.isFinite(startedAt) || !Number.isFinite(new Date(startedAt).valueOf())) throw new S.SafetyError('The device clock could not be verified.','AGE_POLICY');
      const cutoffAt = new Date(startedAt - minAgeDays * S.DAY_MS).toISOString();
      // Frozen separately from display state: a UI filter or deletion message
      // cannot relax the policy that produced the reviewed candidate list.
      this.policy = Object.freeze({minAgeDays,cutoffAt,keepPinned,keepProjects,includeArchived});
      this.state = {...initialState(),phase:'scanning',includeArchived,minAgeDays,cutoffAt,keepPinned,keepProjects};
      this.raw.clear();
      this.recordsById.clear();
      this.projectIds = new Set();
      this.reviewQueue = [];
      this.reviewCursor = 0;
      this.scanTime = 0;
      this.cancelled = false;
      this.finishRequested = false;
      this.controller = new AbortController();
      this.event('info','Read-only scan started. No chats will be deleted during scanning.');
      this.event('info',`Rules: pinned chats ${keepPinned ? 'excluded' : 'included'}; Project and GPT-associated chats ${keepProjects ? 'excluded' : 'included'}. Only chats last active before ${cutoffAt} can be eligible (${minAgeDays} ${minAgeDays === 1 ? 'day' : 'days'}).`);
      this.job = this.runJob(() => this.scan(),false);
      return this.state;
    }
    startContinue({scanId} = {}) {
      this.assertIdle();
      const resumable = (this.state.phase === 'ready' && this.state.completedScan) || (this.state.phase === 'done' && this.state.operationCompleted);
      if (!resumable || !scanId || scanId !== this.state.scanId || this.state.error || this.state.records.some(record=>record.result === 'unknown' || record.result === 'failed')) throw new S.SafetyError('This review cannot be continued. Start a new scan after a stopped or failed operation.','STALE');
      this.assertCooldownEnded();
      this.assertCachedInventory();
      this.cancelled = false;
      this.finishRequested = false;
      this.controller = new AbortController();
      this.state.phase = 'scanning';
      this.state.completedScan = false;
      this.state.operationCompleted = false;
      this.state.error = null;
      this.state.errorCode = null;
      this.state.retryAt = null;
      this.state.pause = null;
      this.progress({message:this.state.pendingCount ? 'Continuing the remaining checks using the saved inventory…' : 'Refreshing your identity for a new review of checked chats…'});
      this.event('info',`Continuing the saved review: ${this.state.pendingCount} pending check${this.state.pendingCount === 1 ? '' : 's'}. No chats will be deleted.`);
      this.job = this.runJob(() => this.continueScan(),false);
      return this.state;
    }
    finishReview() {
      if (!['scanning','paused'].includes(this.state.phase) || !this.state.inventoryComplete) throw new S.SafetyError('Review checked chats is available only after the complete inventory has loaded during a scan.','CHECKPOINT');
      this.finishRequested = true;
      this.state.phase = 'stopping';
      this.progress({message:'Preparing the checked chats for review. Remaining chats stay pending.'});
      this.controller?.abort();
      this.pendingScanPause?.reject(A.abortError());
      return this.state;
    }
    async runJob(task,isDeletion) {
      try {
        await this.withLock(async () => { this.checkCancelled(); await task(); });
      } catch (error) {
        if (!isDeletion && this.finishRequested && this.state.inventoryComplete && error.name === 'AbortError') {
          try {
            this.assertCachedInventory();
            this.completeReview(true);
            return;
          } catch (checkpointError) { error = checkpointError; }
        }
        this.state.completedScan = false;
        this.state.operationCompleted = false;
        this.state.pause = null;
        if (error.name === 'AbortError') {
          this.state.phase = isDeletion ? 'done' : 'idle';
          this.state.errorCode = null;
          this.state.retryAt = null;
          this.progress({message:'Stopped. Run a new scan before deleting more chats.'});
          this.event('info','Stopped. No further deletion requests will be sent.');
        } else {
          this.state.phase = 'error';
          this.state.error = typeof error.message === 'string' ? error.message : 'The operation stopped. Scan again before continuing.';
          this.state.errorCode = error.code || null;
          this.state.retryAt = Number.isFinite(error.retryAt) ? error.retryAt : null;
          const limited = error.code === 'RATE_LIMIT' || error.code === 'REQUEST_BUDGET';
          const message = limited
            ? `${isDeletion ? 'Deletion stopped and cannot be resumed.' : 'Scan stopped.'} No automatic retry. Wait for the request cooldown and confirm ChatGPT works normally before starting another scan.`
            : 'Stopped. Review the message, then scan again.';
          this.progress({message});
          this.event('error',limited ? `${this.state.error} ${message}` : this.state.error);
        }
      } finally {
        this.mutating = false;
        this.controller = null;
        this.finishRequested = false;
      }
    }
    async scan() {
      const signal = this.controller.signal;
      this.progress({current:0,total:0,message:'Verifying your account and workspace…'});
      await this.api.connect({signal});
      this.state.account = this.api.publicAccount();
      this.checkCancelled();
      const projects = await this.api.listProjectConversations({onProgress:p=>this.progress(p),signal});
      if (!(projects?.ids instanceof Set) || !Array.isArray(projects.records)) throw new S.SafetyError('The Project inventory is incomplete. Nothing can be deleted.','INCOMPLETE');
      this.projectIds = new Set(projects.ids);
      this.event('info',`Indexed ${projects.ids.size} Project conversation${projects.ids.size === 1 ? '' : 's'}. Project/GPT exclusion is ${this.policy.keepProjects ? 'on' : 'off'}.`);
      const normal = await this.api.listConversations({archived:false,onProgress:p=>this.progress(p),signal});
      const archived = this.state.includeArchived ? await this.api.listConversations({archived:true,onProgress:p=>this.progress(p),signal}) : [];
      if (!Array.isArray(normal) || !Array.isArray(archived)) throw new S.SafetyError('The conversation inventory is incomplete.','INCOMPLETE');
      let historyChanged = this.api.historyChanged === true;
      for (const collection of [{rows:normal,archived:false},{rows:archived,archived:true}]) {
        for (const raw of collection.rows) {
          const id = S.chatId(raw);
          const incoming = S.metadataOnly(raw);
          // Preserve requested archived scope when the endpoint omits its flag.
          if ((collection.archived || raw._archivedScan === true) && !Object.prototype.hasOwnProperty.call(incoming,'is_archived')) incoming.is_archived = true;
          if (this.raw.has(id)) {
            this.raw.set(id,S.mergeHistoryRecords(this.raw.get(id),incoming));
            historyChanged = true;
          } else {
            this.raw.set(id,incoming);
          }
        }
      }
      if (historyChanged) {
        this.state.historyNotice = 'ChatGPT returned changing counts or overlapping pages. This review covers the chats found; conflicting entries are kept, and some chats may be absent.';
        this.event('info',this.state.historyNotice);
      }
      for (const raw of projects.records) {
        const id = S.chatId(raw);
        if (!this.projectIds.has(id)) throw new S.SafetyError('Project membership records disagree. Scan stopped.','INCOMPLETE');
        if (!this.raw.has(id)) {
          this.raw.set(id,S.metadataOnly(raw));
        }
      }
      this.checkCancelled();
      this.state.records = [...this.raw.values()].map(raw=>{
        const record = S.toRecord(raw,'pending','Waiting for a detail check.');
        // A detail response cannot make incomplete or conflicting list metadata
        // eligible under the selected rules. Classify these rows without a GET.
        const preliminary = S.classifyConversation(raw,raw,this.projectIds,this.policy);
        if (preliminary.classification !== 'eligible') {
          Object.assign(record,preliminary);
        } else if (!this.policy.includeArchived && raw.is_archived === true) {
          Object.assign(record,preliminary,{classification:'unverified',reason:'Already archived; outside the scan scope.'});
        } else {
          Object.assign(record,preliminary,{classification:'pending',reason:'Waiting for a detail check.'});
          this.reviewQueue.push(record.id);
        }
        return record;
      });
      this.recordsById = new Map(this.state.records.map(record=>[record.id,record]));
      this.state.pendingCount = this.reviewQueue.length;
      this.state.inventoryComplete = true;
      await this.reviewPending();
    }
    async continueScan() {
      const signal = this.controller.signal;
      await this.api.checkIdentity({signal});
      this.checkCancelled();
      this.assertCachedInventory();
      await this.reviewPending({identityChecked:true});
    }
    async reviewPending({identityChecked = false} = {}) {
      const signal = this.controller.signal;
      let checkedAny = false;
      while (this.reviewCursor < this.reviewQueue.length) {
        this.checkCancelled();
        const record = this.recordsById.get(this.reviewQueue[this.reviewCursor]);
        const raw = record && this.raw.get(record.id);
        if (!record || !raw || record.classification !== 'pending') throw new S.SafetyError('The pending review queue could not be verified. Start a new scan.','INCOMPLETE');
        this.progress({current:this.state.records.length-this.state.pendingCount,total:this.state.records.length,message:`Checking chats against the selected rules: ${this.state.pendingCount} pending…`});
        try {
          const detail = await this.api.getConversation(record.id,{signal});
          this.checkCancelled();
          Object.assign(record,S.classifyConversation(raw,detail,this.projectIds,this.policy));
          if (record.classification === 'eligible' && !this.policy.includeArchived && detail.is_archived === true) Object.assign(record,{classification:'unverified',reason:'This chat was archived after the history list loaded.'});
        } catch (error) {
          if (error.code !== 'NOT_FOUND') throw error;
          this.checkCancelled();
          Object.assign(record,{classification:'unverified',reason:'Chat details were unavailable; this chat will be kept.'});
        }
        // Completed failures advance too. An interrupted read stays pending at
        // this exact cursor, so continuing never restarts earlier checks.
        this.reviewCursor++;
        this.state.pendingCount--;
        checkedAny = true;
        if (this.state.pendingCount) await this.delay(200,signal);
      }
      if (!identityChecked || checkedAny) await this.api.checkIdentity({signal});
      this.checkCancelled();
      this.completeReview(false);
    }
    completeReview(checkpoint) {
      const now = this.now();
      if (!Number.isFinite(now) || !Number.isFinite(new Date(now).valueOf())) throw new S.SafetyError('The device clock could not be verified.','AGE_POLICY');
      this.state.pendingCount = this.state.records.filter(record=>record.classification === 'pending').length;
      this.state.scanId = this.randomId();
      this.scanTime = now;
      this.state.completedScan = true;
      this.state.phase = 'ready';
      this.state.pause = null;
      const eligible = this.state.records.filter(record=>record.classification === 'eligible' && !record.result).length;
      const waiting = Number.isFinite(this.state.retryAt) && now < this.state.retryAt;
      const message = waiting ? 'Checked chats are ready to review. The saved request cooldown still applies; nothing resumes or deletes automatically.' : this.state.pendingCount ? `Checked chats are ready to review. ${this.state.pendingCount} chats remain pending; continue checking when you choose.` : 'Review ready. Select the chats you want to delete.';
      this.progress({current:this.state.records.length-this.state.pendingCount,total:this.state.records.length,message});
      this.event('success',`${checkpoint ? 'Review checkpoint saved' : 'Review ready'}: ${eligible} eligible chat${eligible === 1 ? '' : 's'}, ${this.state.pendingCount} pending. No deletions performed.`);
    }
    startDelete({ids,scanId,confirmation} = {}) {
      this.assertIdle();
      if (!this.state.completedScan || this.state.phase !== 'ready' || !scanId || scanId !== this.state.scanId) throw new S.SafetyError('Prepare a current review before deleting chats.','STALE');
      this.assertCooldownEnded();
      if (this.now() - this.scanTime > 30 * 60 * 1000 || this.now() < this.scanTime) throw new S.SafetyError('This review expired or the device clock changed. Refresh or continue the saved review before deleting.','STALE');
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > DELETION_BATCH_LIMIT || new Set(ids).size !== ids.length) throw new S.SafetyError(`Choose between 1 and ${DELETION_BATCH_LIMIT} distinct eligible chats. Each deletion batch is limited to ${DELETION_BATCH_LIMIT}.`,'SELECTION');
      if (confirmation !== `DELETE ${ids.length}`) throw new S.SafetyError(`Type DELETE ${ids.length} exactly to confirm.`, 'CONFIRMATION');
      const byId = new Map(this.state.records.map(r=>[r.id,r]));
      for (const id of ids) {
        S.assertChatId(id);
        const record = byId.get(id);
        if (!record || record.classification !== 'eligible' || record.result || (this.policy.keepProjects && this.projectIds.has(id)) || !this.raw.has(id)) throw new S.SafetyError('The selection contains an excluded, pending, unverified, or previously processed chat.','SELECTION');
      }
      this.api.assertContext();
      this.cancelled = false;
      this.finishRequested = false;
      this.controller = new AbortController();
      this.state.phase = 'deleting';
      // Approval is single-use. A healthy batch can request a fresh review;
      // stopped or failed deletion jobs require a completely new scan.
      this.state.completedScan = false;
      this.state.operationCompleted = false;
      this.state.error = null;
      this.state.errorCode = null;
      this.state.retryAt = null;
      this.progress({current:0,total:ids.length,message:'Rechecking your account and the selected rules…'});
      this.event('info',`You confirmed deletion of ${ids.length} selected chat${ids.length === 1 ? '' : 's'}.`);
      this.event('info',`Rechecking the saved exclusion rules and last activity against the reviewed cutoff ${this.policy.cutoffAt}.`);
      this.job = this.runJob(() => this.deleteSelected(ids.map(id=>byId.get(id))),true);
      return this.state;
    }
    async deleteSelected(records) {
      const signal = this.controller.signal;
      await this.api.checkIdentity({signal});
      this.checkCancelled();
      if (this.policy.keepProjects) {
        const freshProjects = await this.api.listProjectConversations({signal,onProgress:p=>this.progress({...p,message:`Rechecking protection. ${p.message}`})});
        if (!(freshProjects?.ids instanceof Set) || !Array.isArray(freshProjects.records)) throw new S.SafetyError('The fresh Project inventory is incomplete. No deletion can proceed.','INCOMPLETE');
        for (const raw of freshProjects.records) {
          if (!freshProjects.ids.has(S.chatId(raw))) throw new S.SafetyError('Fresh Project membership records disagree. No deletion can proceed.','INCOMPLETE');
        }
        // Protection is sticky for the entire review, even if a chat left a Project.
        for (const id of freshProjects.ids) this.projectIds.add(id);
      }
      this.progress({current:0,total:records.length,message:'Rechecking the selected rules and last activity before each deletion…'});
      let processed = 0;
      let deletedCount = 0;
      for (const record of records) {
        this.checkCancelled();
        if (this.policy.keepProjects && this.projectIds.has(record.id)) {
          Object.assign(record,{classification:'protected',reason:'Now listed inside a Project.',result:'skipped',resultReason:'Moved into a Project after the scan.'});
          this.event('info','Kept a selected chat because it is now listed inside a Project.');
        } else {
          let mutationStarted = false;
          try {
            await this.api.checkIdentity({signal});
            this.checkCancelled();
            const detail = await this.api.getConversation(record.id,{signal});
            this.checkCancelled();
            const fresh = S.classifyConversation(this.raw.get(record.id),detail,this.projectIds,this.policy);
            if (fresh.classification !== 'eligible') {
              Object.assign(record,fresh,{result:'skipped',resultReason:fresh.reason});
              this.event('info',`Kept a selected chat: ${fresh.reason}`);
            } else if (!this.policy.includeArchived && detail.is_archived === true) {
              Object.assign(record,{classification:'unverified',reason:'Newly archived; outside the scan scope.',result:'skipped',resultReason:'This chat is now archived.'});
            } else {
              this.api.assertContext();
              this.checkCancelled();
              // The API may still wait for its request gate. Mark the mutation
              // only at its synchronous submission boundary, after that wait.
              await this.api.deleteConversation(record.id,{signal,beforeSubmit:() => {
                this.api.assertContext();
                this.checkCancelled();
                this.mutating = true;
                mutationStarted = true;
              }});
              this.mutating = false;
              record.result = 'deleted';
              record.resultReason = 'ChatGPT confirmed the individual deletion.';
              deletedCount++;
              this.event('success',`ChatGPT confirmed deletion ${deletedCount}.`);
            }
          } catch (error) {
            this.mutating = false;
            if (mutationStarted) {
              record.result = 'unknown';
              record.resultReason = 'A deletion was submitted but not safely confirmed. No retry was attempted.';
              this.event('error',record.resultReason);
              if (error.name === 'AbortError') throw new A.ApiError(record.resultReason,'MUTATION_UNKNOWN');
              throw error;
            }
            if (error.name === 'AbortError') throw error;
            if (error.code === 'NOT_FOUND') {
              record.classification = 'unverified';
              record.result = 'skipped';
              record.resultReason = 'Chat details are no longer available.';
            } else {
              record.result = 'failed';
              record.resultReason = error.message;
              throw error;
            }
          }
        }
        processed++;
        this.progress({current:processed,total:records.length,message:`Processed ${processed} of ${records.length} selected chats.`});
        this.checkCancelled();
        if (processed < records.length) await this.delay(900,signal);
      }
      this.state.phase = 'done';
      this.state.operationCompleted = true;
      const deleted = records.filter(r=>r.result === 'deleted').length;
      const skipped = records.filter(r=>r.result === 'skipped').length;
      this.progress({current:processed,total:records.length,message:`Finished: ${deleted} deleted, ${skipped} kept. Use Review remaining for another batch; refresh ChatGPT after all cleanup is finished.`});
      this.event('success',`Finished: ${deleted} deleted and ${skipped} kept. Request a new review before selecting and confirming another batch.`);
    }
    cancel() {
      if (!BUSY.has(this.state.phase)) return this.state;
      this.cancelled = true;
      this.finishRequested = false;
      this.state.phase = 'stopping';
      this.progress({message:this.mutating ? 'Stopping after the current deletion returns. An in-flight deletion cannot be undone.' : 'Stopping…'});
      if (!this.mutating) {
        this.controller?.abort();
        this.pendingScanPause?.reject(A.abortError());
      }
      return this.state;
    }
  }
  const exported = {KeeperEngine,initialState};
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  root.ProjectKeeperEngine = exported;
})(globalThis);
