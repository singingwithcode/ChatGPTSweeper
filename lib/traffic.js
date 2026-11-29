/* Shared request pacing and server cooldowns. Stores timestamps only. */
(function (root) {
  'use strict';
  const POLICY = Object.freeze({minIntervalMs:1000,fallbackCooldownMs:60*1000});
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
      if (typeof read !== 'function' || typeof write !== 'function') throw new TrafficLimitError('Request pacing storage is unavailable. No requests can be sent.');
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
      let state=saved===undefined ? {version:2,lastRequestAt:0,cooldownUntil:0} : saved;
      if (state?.version===1) {
        // v1 stored an extension-imposed hourly budget. Remove that obsolete
        // budget, but preserve saved 429 cooldowns: v1 did not retain enough
        // information to distinguish its fallback from a server Retry-After.
        if (!Array.isArray(state.requests) || state.requests.length>120 || !state.requests.every(stamp) || !stamp(state.lastRequestAt) || !stamp(state.cooldownUntil) || (state.budgetUntil!==undefined && !stamp(state.budgetUntil))) {
          throw new TrafficLimitError('Saved request pacing data could not be verified. No requests can be sent.');
        }
        if (state.requests.some(time=>time>state.lastRequestAt)) throw new TrafficLimitError('Saved request timestamps disagree. No requests can be sent.');
        state={version:2,lastRequestAt:state.lastRequestAt,cooldownUntil:state.cooldownUntil};
        await this.write(state);
      }
      if (!state || state.version!==2 || !stamp(state.lastRequestAt) || !stamp(state.cooldownUntil)) {
        throw new TrafficLimitError('Saved request pacing data could not be verified. No requests can be sent.');
      }
      return {now,state:{version:2,lastRequestAt:state.lastRequestAt,cooldownUntil:state.cooldownUntil}};
    }
    view(state,now) {
      const cooldown=state.cooldownUntil>now ? state.cooldownUntil : 0;
      const nextRequestAt=state.lastRequestAt ? state.lastRequestAt+POLICY.minIntervalMs : 0;
      const reason=cooldown ? 'cooldown' : nextRequestAt>now ? 'paced' : null;
      return {allowed:reason===null,reason,retryAt:reason ? Math.max(cooldown,nextRequestAt) : 0,cooldownUntil:state.cooldownUntil,nextRequestAt,policy:POLICY};
    }
    status() {
      return this.serial(async()=>{
        const {state,now}=await this.load();
        return this.view(state,now);
      });
    }
    reserve() {
      return this.serial(async()=>{
        const {state,now}=await this.load();
        const status=this.view(state,now);
        if (!status.allowed) return status;
        state.lastRequestAt=now;
        // Reserve the next start time before permission is returned. Other
        // tabs share this spacing even if this tab closes before its fetch.
        await this.write(state);
        return {...this.view(state,now),allowed:true,reason:null,retryAt:0};
      });
    }
    recordRateLimit(retryAt=0) {
      return this.serial(async()=>{
        const {state,now}=await this.load();
        const deadline=stamp(retryAt) && retryAt>now ? retryAt : now+POLICY.fallbackCooldownMs;
        state.cooldownUntil=Math.max(state.cooldownUntil,deadline);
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
        throw new TrafficLimitError('Request pacing could not be checked. No request was sent.');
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
            await delay(Math.max(1,Math.min(POLICY.minIntervalMs,status.retryAt-now())),signal);
            continue;
          }
          if (status.reason==='cooldown') throw new TrafficLimitError('A cooldown saved after ChatGPT returned HTTP 429 is still active. No retry will happen automatically.','RATE_LIMIT',status.retryAt);
          throw new TrafficLimitError('The request guard returned an unfamiliar response. No request was sent.');
        }
      },
      recordRateLimit:retryAt=>message('RATE_LIMIT',{retryAt}),
      status:()=>message('GET_TRAFFIC_STATE')
    };
  }
  const exported={TrafficGate,TrafficLimitError,createChromeTrafficClient,POLICY,STORAGE_KEY};
  if (typeof module!=='undefined' && module.exports) module.exports=exported;
  root.ProjectKeeperTraffic=exported;
})(globalThis);
