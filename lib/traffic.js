/* Extension-wide request pacing. Stores timestamps only; never account/chat data. */
(function (root) {
  'use strict';
  const POLICY = Object.freeze({minIntervalMs:10000,windowMs:60*60*1000,maxRequests:120,cooldownMs:60*60*1000});
  const STORAGE_KEY = 'projectKeeperTrafficV1';
  class TrafficLimitError extends Error {
    constructor(message,code='TRAFFIC_GUARD',retryAt=0) { super(message); this.name='TrafficLimitError'; this.code=code; this.retryAt=retryAt; }
  }
  const stamp = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8640000000000000;
  function stopped() { const error=new Error('Stopped by you.'); error.name='AbortError'; return error; }
  function wait(ms,signal) {
    return new Promise((resolve,reject)=>{
      if (signal?.aborted) return reject(stopped());
      const timer=setTimeout(done,ms);
      function done() { signal?.removeEventListener('abort',cancel); resolve(); }
      function cancel() { clearTimeout(timer); signal?.removeEventListener('abort',cancel); reject(stopped()); }
      signal?.addEventListener('abort',cancel,{once:true});
    });
  }
  class TrafficGate {
    constructor({read,write,now=()=>Date.now()}) {
      if (typeof read !== 'function' || typeof write !== 'function') throw new TrafficLimitError('Request-limit storage is unavailable. No requests can be sent.');
      this.read=read; this.write=write; this.now=now; this.queue=Promise.resolve();
    }
    serial(task) {
      const next=this.queue.then(task,task);
      this.queue=next.catch(()=>{});
      return next;
    }
    async load() {
      const now=this.now();
      if (!stamp(now) || now===0) throw new TrafficLimitError('The device clock could not be verified. No requests can be sent.');
      const saved=await this.read();
      const state=saved===undefined ? {version:1,requests:[],lastRequestAt:0,cooldownUntil:0,budgetUntil:0} : saved;
      if (!state || state.version!==1 || !Array.isArray(state.requests) || state.requests.length>POLICY.maxRequests || !state.requests.every(stamp) || !stamp(state.lastRequestAt) || !stamp(state.cooldownUntil) || (state.budgetUntil!==undefined && !stamp(state.budgetUntil))) {
        throw new TrafficLimitError('Saved request-limit data could not be verified. No requests can be sent.');
      }
      const requests=state.requests.filter(time=>time>now-POLICY.windowMs).sort((a,b)=>a-b);
      if (requests.length && state.lastRequestAt<requests[requests.length-1]) throw new TrafficLimitError('Saved request timestamps disagree. No requests can be sent.');
      return {now,state:{version:1,requests,lastRequestAt:state.lastRequestAt,cooldownUntil:state.cooldownUntil,budgetUntil:state.budgetUntil || 0}};
    }
    view(state,now,minimumRemaining=0) {
      const remaining=Math.max(0,POLICY.maxRequests-state.requests.length);
      const cooldown=state.cooldownUntil>now ? state.cooldownUntil : 0;
      // Once exhausted, wait for the whole occupied window to clear. Otherwise
      // a manual resume would open one slot and immediately pause again.
      const budget=Math.max(state.budgetUntil,remaining===0 ? state.requests[state.requests.length-1]+POLICY.windowMs : 0);
      const nextRequestAt=state.lastRequestAt ? state.lastRequestAt+POLICY.minIntervalMs : 0;
      const nextWindowSlotAt=state.requests.length ? state.requests[0]+POLICY.windowMs : 0;
      const slotsToRelease=Math.max(0,minimumRemaining-remaining);
      const enoughSlotsAt=slotsToRelease ? state.requests[slotsToRelease-1]+POLICY.windowMs : now;
      const capacityAt=Math.max(enoughSlotsAt,cooldown,budget,nextRequestAt);
      const capacityRetryAt=capacityAt>now ? capacityAt : 0;
      const reason=cooldown ? 'cooldown' : budget>now ? 'budget' : nextRequestAt>now ? 'paced' : null;
      return {allowed:reason===null,reason,retryAt:reason ? Math.max(cooldown,budget,nextRequestAt) : 0,remaining,used:state.requests.length,cooldownUntil:state.cooldownUntil,budgetUntil:state.budgetUntil,nextRequestAt,nextWindowSlotAt,capacityRetryAt,policy:POLICY};
    }
    status(minimumRemaining=0) {
      return this.serial(async()=>{
        if (!Number.isInteger(minimumRemaining) || minimumRemaining<0 || minimumRemaining>POLICY.maxRequests) throw new TrafficLimitError('The requested allowance could not be verified. No requests can be sent.');
        const {state,now}=await this.load();
        return this.view(state,now,minimumRemaining);
      });
    }
    reserve() {
      return this.serial(async()=>{
        const {state,now}=await this.load();
        if (state.requests.length===POLICY.maxRequests && state.budgetUntil<=now) {
          state.budgetUntil=state.requests[state.requests.length-1]+POLICY.windowMs;
          await this.write(state);
        }
        const status=this.view(state,now);
        if (!status.allowed) return status;
        state.requests.push(now);
        state.lastRequestAt=now;
        // A request is counted before permission is returned, even if the tab
        // closes or a later account/cancellation check prevents the fetch.
        await this.write(state);
        return {...this.view(state,now),allowed:true,reason:null,retryAt:0};
      });
    }
    recordRateLimit(retryAt=0) {
      return this.serial(async()=>{
        const {state,now}=await this.load();
        state.cooldownUntil=Math.max(state.cooldownUntil,now+POLICY.cooldownMs,stamp(retryAt) ? retryAt : 0);
        await this.write(state);
        return this.view(state,now);
      });
    }
  }
  function createChromeTrafficClient(chromeApi,{now=()=>Date.now(),delay=wait}={}) {
    if (typeof chromeApi?.runtime?.sendMessage !== 'function') throw new TrafficLimitError('The extension request guard is unavailable. Reload the extension and refresh ChatGPT.');
    async function message(action,extra={}) {
      let result;
      try { result=await chromeApi.runtime.sendMessage({channel:'project-keeper-traffic',action,...extra}); }
      catch { throw new TrafficLimitError('The extension request guard is unavailable. No request was sent. Reload the extension and refresh ChatGPT.'); }
      if (result?.ok!==true || !result.state || typeof result.state.allowed!=='boolean' || !stamp(result.state.retryAt)) {
        throw new TrafficLimitError('The saved request limit could not be checked. No request was sent.');
      }
      return result.state;
    }
    return {
      async beforeRequest({signal}={}) {
        for (;;) {
          if (signal?.aborted) throw stopped();
          const status=await message('RESERVE_REQUEST');
          if (signal?.aborted) throw stopped();
          if (status.allowed) return status;
          if (status.reason==='paced') {
            await delay(Math.max(1,Math.min(10000,status.retryAt-now())),signal);
            continue;
          }
          if (status.reason==='cooldown') throw new TrafficLimitError('ChatGPT previously limited requests. Project Keeper is keeping its saved cooldown. No retry will happen automatically. If messaging is affected, disable the extension and refresh ChatGPT.','RATE_LIMIT',status.retryAt);
          if (status.reason==='budget') throw new TrafficLimitError('Project Keeper reached its own limit of 120 requests per hour. This is a local traffic limit, not a ChatGPT quota. Nothing resumes automatically.','REQUEST_BUDGET',status.retryAt);
          throw new TrafficLimitError('The request guard returned an unfamiliar response. No request was sent.');
        }
      },
      recordRateLimit:retryAt=>message('RATE_LIMIT',{retryAt}),
      status:(minimumRemaining=0)=>message('GET_TRAFFIC_STATE',{minimumRemaining})
    };
  }
  const exported={TrafficGate,TrafficLimitError,createChromeTrafficClient,POLICY,STORAGE_KEY};
  if (typeof module!=='undefined' && module.exports) module.exports=exported;
  root.ProjectKeeperTraffic=exported;
})(globalThis);
