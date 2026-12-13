'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('api', Object.freeze({
  getState: () => ipcRenderer.invoke('app:get-state'),
  applyProxy: (value) => ipcRenderer.invoke('proxy:apply', value),
  testProxy: (value) => ipcRenderer.invoke('proxy:test', value),
  onProxyStatus: (callback) => subscribe('proxy:status', callback),
  onUpsert: (callback) => subscribe('records:upsert', callback),
  onReset: (callback) => subscribe('records:reset', callback),
  onSiteReset: (callback) => subscribe('records:site-reset', callback),
  onSiteChanged: (callback) => subscribe('site:changed', callback),
  copy: (value) => ipcRenderer.invoke('records:copy', value),
  clear: (siteKey) => ipcRenderer.send('records:clear', siteKey),
  navigate: (key) => ipcRenderer.send('site:navigate', key),
  exportRecord: (value) => ipcRenderer.invoke('records:export', value),
}));
