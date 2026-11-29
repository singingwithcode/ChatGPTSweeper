'use strict';
importScripts('lib/traffic.js');
const {TrafficGate,STORAGE_KEY}=globalThis.ProjectKeeperTraffic;
const traffic=new TrafficGate({
  read:async()=> (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY],
  write:async state=>chrome.storage.local.set({[STORAGE_KEY]:state})
});
// The service worker is the only allocator. All tabs share persisted limits;
// reopening the review or restarting the worker cannot reset the budget.
chrome.runtime.onMessage.addListener((message,sender,sendResponse)=>{
  if (sender.id!==chrome.runtime.id || message?.channel!=='project-keeper-traffic') return;
  let url;
  try { url=new URL(sender.url); } catch { return; }
  const content=url.origin==='https://chatgpt.com' && Number.isInteger(sender.tab?.id) && sender.frameId===0;
  const review=url.protocol==='chrome-extension:' && url.hostname===chrome.runtime.id && url.pathname==='/app.html';
  if (!content && !(review && message.action==='GET_TRAFFIC_STATE')) return;
  let job;
  switch(message.action) {
    case 'RESERVE_REQUEST': job=traffic.reserve(); break;
    case 'RATE_LIMIT': job=traffic.recordRateLimit(message.retryAt); break;
    case 'GET_TRAFFIC_STATE': job=traffic.status(message.minimumRemaining); break;
    default: return;
  }
  job.then(state=>sendResponse({ok:true,state}),()=>sendResponse({ok:false,error:'Request-limit storage is unavailable. No request can proceed.'}));
  return true;
});
// activeTab grants access only when you click the extension. There is no
// always-on content script and no permission to read other sites.
chrome.action.onClicked.addListener(async tab => {
  let uiUrl = chrome.runtime.getURL('app.html');
  try {
    const url = new URL(tab.url || 'about:blank');
    if (url.origin !== 'https://chatgpt.com' || !Number.isInteger(tab.id)) {
      await chrome.tabs.create({url:uiUrl});
      return;
    }
    await chrome.scripting.executeScript({target:{tabId:tab.id},files:['lib/safety.js','lib/traffic.js','lib/api.js','lib/engine.js','content.js'],world:'ISOLATED'});
    uiUrl += `?tab=${tab.id}`;
  } catch {
    uiUrl += '?connection=failed';
  }
  await chrome.tabs.create({url:uiUrl});
});
