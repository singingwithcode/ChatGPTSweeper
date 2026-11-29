(function () {
  'use strict';
  if (location.origin !== 'https://chatgpt.com' || window.top !== window || globalThis.__projectKeeperController) return;
  const {SafetyError} = globalThis.ProjectKeeperSafety;
  const {ChatGPTApi} = globalThis.ProjectKeeperApi;
  const {createChromeTrafficClient} = globalThis.ProjectKeeperTraffic;
  const {KeeperEngine} = globalThis.ProjectKeeperEngine;
  const engine = new KeeperEngine({
    api:new ChatGPTApi({traffic:createChromeTrafficClient(chrome)}),
    withLock: async callback => {
      if (!navigator.locks?.request) throw new SafetyError('This browser cannot coordinate safe operation across tabs. Use a current desktop Chrome version.','LOCK');
      return navigator.locks.request('project-keeper-exclusive-operation-v1',{mode:'exclusive',ifAvailable:true},async lock => {
        if (!lock) throw new SafetyError('Project Keeper is already working in another ChatGPT tab. Finish or stop that operation first.','BUSY');
        return callback();
      });
    }
  });
  Object.defineProperty(globalThis,'__projectKeeperController',{value:engine,writable:false,configurable:false});
  chrome.runtime.onMessage.addListener((message,sender,sendResponse) => {
    if (sender.id !== chrome.runtime.id || message?.channel !== 'project-keeper') return;
    // Only this extension's review page can control a run. No web-page bridge.
    let senderUrl;
    try { senderUrl = new URL(sender.url); } catch { return; }
    if (senderUrl.protocol !== 'chrome-extension:' || senderUrl.hostname !== chrome.runtime.id || senderUrl.pathname !== '/app.html') return;
    try {
      if (['START_SCAN','RESUME_SCAN','CONTINUE_SCAN','REFRESH_REVIEW','REVIEW_CHECKED','DELETE'].includes(message.action) && message.clientVersion !== '1.4.0') {
        throw new SafetyError('Project Keeper was updated. Close this review, reload the extension, refresh ChatGPT, and reopen Project Keeper v1.4.0.','VERSION');
      }
      switch (message.action) {
        case 'GET_STATE': break;
        case 'START_SCAN': engine.startScan({includeArchived:message.includeArchived,minAgeDays:message.minAgeDays,keepPinned:message.keepPinned,keepProjects:message.keepProjects}); break;
        case 'RESUME_SCAN': engine.resumeScan(); break;
        case 'CONTINUE_SCAN': engine.startContinue({scanId:message.scanId}); break;
        case 'REFRESH_REVIEW': engine.startRefreshReview({scanId:message.scanId}); break;
        case 'REVIEW_CHECKED': engine.finishReview(); break;
        case 'DELETE': engine.startDelete({ids:message.ids,scanId:message.scanId,confirmation:message.confirmation}); break;
        case 'CANCEL': engine.cancel(); break;
        default: throw new SafetyError('Unknown operation.');
      }
      sendResponse({ok:true,state:engine.state});
    } catch (error) {
      sendResponse({ok:false,error:error.message || 'The operation could not proceed.',errorCode:error.code || null,retryAt:Number.isFinite(error.retryAt) ? error.retryAt : null});
    }
    return false;
  });
  // Navigating/reloading the original page abandons this in-memory controller.
  // It never persists or auto-resumes a queue after a reload.
  window.addEventListener('pagehide',() => engine.cancel(),{once:true});
})();
