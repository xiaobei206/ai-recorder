'use strict';

const path = require('node:path');
const fs = require('node:fs');
const {
  app, BaseWindow, WebContentsView, ipcMain, session, clipboard, dialog,
} = require('electron');
const { Store } = require('./store');
const { attachNetwork } = require('./network');
const { isTarget } = require('./parsers');
const { ProxyManager } = require('./proxy/proxy-manager');

const SITES = Object.freeze({
  deepseek: { label: 'DeepSeek', url: 'https://chat.deepseek.com', partition: 'persist:site' },
  gemini: { label: 'Gemini', url: 'https://gemini.google.com/app', partition: 'persist:site-gemini' },
  chatgpt: { label: 'ChatGPT', url: 'https://chatgpt.com', partition: 'persist:site-chatgpt' },
});
const SITE_KEYS = Object.keys(SITES);
const PANEL_WIDTH = 440;

let windowRef = null;
let siteViews = new Map();
let siteSessions = new Map();
let loadedSites = new Set();
let panelView = null;
let activeSite = 'deepseek';
let store = null;
let proxyManager = null;
let detachNetworks = new Map();
let proxyLoginHandler = null;
let shutdownStarted = false;
let allowQuit = false;

function validWebUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch (_error) {
    return false;
  }
}

function isPanelSender(event) {
  return Boolean(panelView && event.sender === panelView.webContents);
}

function siteKeyForWebContents(webContents) {
  for (const [key, view] of siteViews) {
    if (view.webContents === webContents) return key;
  }
  return '';
}

function sendProxyState(state) {
  if (panelView && !panelView.webContents.isDestroyed()) {
    panelView.webContents.send('proxy:status', state);
  }
}

function currentSiteInfo() {
  const config = SITES[activeSite];
  const view = siteViews.get(activeSite);
  let host = '';
  if (view) {
    try { host = new URL(view.webContents.getURL()).hostname; } catch (_error) {}
  }
  return { key: activeSite, label: config.label, host: host };
}

function announceActiveSite() {
  if (panelView && !panelView.webContents.isDestroyed()) {
    panelView.webContents.send('site:changed', currentSiteInfo());
  }
}

function layoutViews() {
  if (!windowRef || !panelView || !siteViews.size) return;
  const bounds = windowRef.getContentBounds();
  const panelWidth = Math.min(PANEL_WIDTH, Math.max(360, Math.floor(bounds.width * 0.45)));
  const siteWidth = Math.max(320, bounds.width - panelWidth);
  for (const [key, view] of siteViews) {
    view.setBounds({ x: 0, y: 0, width: siteWidth, height: bounds.height });
    view.setVisible(key === activeSite);
  }
  panelView.setBounds({ x: siteWidth, y: 0, width: Math.max(0, bounds.width - siteWidth), height: bounds.height });
}

function selectSite(key) {
  if (!Object.prototype.hasOwnProperty.call(SITES, key) || !siteViews.has(key)) return;
  activeSite = key;
  layoutViews();
  const view = siteViews.get(key);
  if (!loadedSites.has(key)) {
    loadedSites.add(key);
    view.webContents.loadURL(SITES[key].url).catch((error) => {
      loadedSites.delete(key);
      console.error(SITES[key].label + ' 加载失败；请检查网络或代理设置。', error && error.message ? error.message : '');
    });
  }
  announceActiveSite();
}

function registerProxyAuthentication() {
  if (proxyLoginHandler) app.removeListener('login', proxyLoginHandler);
  proxyLoginHandler = (event, webContents, details, authInfo, callback) => {
    if (!authInfo || authInfo.isProxy !== true) return;
    if (!siteKeyForWebContents(webContents)) return;
    const credentials = proxyManager && proxyManager.getAuthCredentials();
    if (!credentials) return;
    event.preventDefault();
    callback(credentials.username, credentials.password);
  };
  app.on('login', proxyLoginHandler);
}

function registerIpc() {
  ipcMain.handle('app:get-state', (event) => {
    if (!isPanelSender(event)) throw new Error('无权读取应用状态。');
    return { entries: store.all(), proxy: proxyManager.publicState(), activeSite: activeSite };
  });
  ipcMain.handle('proxy:apply', async (event, payload) => {
    if (!isPanelSender(event)) throw new Error('无权修改代理设置。');
    if (!payload || typeof payload !== 'object') throw new Error('代理配置无效。');
    return proxyManager.apply(payload);
  });
  ipcMain.handle('proxy:test', async (event, payload) => {
    if (!isPanelSender(event)) throw new Error('无权测试代理设置。');
    if (!payload || typeof payload !== 'object') throw new Error('代理配置无效。');
    return proxyManager.test(payload);
  });
  ipcMain.handle('records:copy', (event, text) => {
    if (!isPanelSender(event)) throw new Error('无权复制记录。');
    if (typeof text !== 'string' || text.length === 0) throw new Error('没有可复制的文字。');
    if (text.length > 5000000) throw new Error('单次复制最多 500 万字符；较大的记录请使用“导出 TXT”或“导出 MD”。');
    clipboard.writeText(text);
    return { copied: true, characters: text.length };
  });
  ipcMain.handle('records:export', async (event, payload) => {
    if (!isPanelSender(event)) throw new Error('无权导出记录。');
    if (!payload || typeof payload !== 'object') throw new Error('导出内容无效。');
    const format = payload.format === 'md' ? 'md' : (payload.format === 'txt' ? 'txt' : '');
    const text = payload.text;
    if (!format) throw new Error('导出格式无效。');
    if (typeof text !== 'string' || text.length > 50000000) throw new Error('导出内容过大或无效。');
    const extension = format;
    const result = await dialog.showSaveDialog(windowRef, {
      title: format === 'md' ? '导出 AI Recorder Markdown 记录' : '导出 AI Recorder 文本记录',
      defaultPath: format === 'md' ? 'ai-recorder-log.md' : 'ai-recorder-log.txt',
      filters: [{ name: format === 'md' ? 'Markdown 文件' : '文本文件', extensions: [extension] }],
    });
    if (result.canceled || !result.filePath) return { saved: false };
    await fs.promises.writeFile(result.filePath, text, 'utf8');
    return { saved: true, format: format };
  });
  ipcMain.on('records:clear', (event, siteKey) => {
    if (!isPanelSender(event) || !SITE_KEYS.includes(siteKey)) return;
    store.clearSite(siteKey).then(() => {
      if (panelView && !panelView.webContents.isDestroyed()) {
        panelView.webContents.send('records:site-reset', { siteKey: siteKey });
      }
    }).catch((error) => {
      console.error('清空 AI 记录失败：', error && error.message ? error.message : '未知错误');
    });
  });
  ipcMain.on('site:navigate', (event, key) => {
    if (!isPanelSender(event) || typeof key !== 'string') return;
    selectSite(key);
  });
  ipcMain.on('dom:update', (event, payload) => {
    const siteKey = siteKeyForWebContents(event.sender);
    if (!siteKey || !payload || typeof payload !== 'object') return;
    const view = siteViews.get(siteKey);
    let host = 'unknown';
    try { host = new URL(view.webContents.getURL()).hostname; } catch (_error) {}
    store.ingestDom({
      id: payload.id,
      site: host,
      siteKey: siteKey,
      text: payload.text,
    });
  });
  ipcMain.on('hook:net', (event, payload) => {
    const siteKey = siteKeyForWebContents(event.sender);
    if (!siteKey || !payload || typeof payload !== 'object') return;
    if (typeof payload.reqId !== 'string' || payload.reqId.length > 300) return;
    if (typeof payload.url !== 'string' || payload.url.length > 4096) return;
    if (typeof payload.chunk !== 'string' || payload.chunk.length > 5 * 1024 * 1024) return;
    if (!/^https:|^wss:/.test(payload.url) || !isTarget(payload.url)) return;
    store.ingestNet({
      reqId: payload.reqId,
      url: payload.url,
      chunk: payload.chunk,
      start: Boolean(payload.start),
      done: Boolean(payload.done),
      source: 'hook',
      siteKey,
    });
  });
}

async function createApplicationWindow() {
  const userData = app.getPath('userData');
  store = new Store(path.join(userData, 'log.json'));

  for (const key of SITE_KEYS) {
    const config = SITES[key];
    siteSessions.set(key, session.fromPartition(config.partition));
  }
  proxyManager = new ProxyManager(Array.from(siteSessions.values()), userData);
  registerProxyAuthentication();
  await proxyManager.initialize();

  windowRef = new BaseWindow({
    width: 1500, height: 950, minWidth: 1050, minHeight: 650,
    title: 'AI Recorder', backgroundColor: '#111827',
  });

  for (const key of SITE_KEYS) {
    const siteSession = siteSessions.get(key);
    const view = new WebContentsView({
      webPreferences: {
        session: siteSession,
        preload: path.join(__dirname, 'preload-site.js'),
        sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
      },
    });
    siteViews.set(key, view);
    view.webContents.setBackgroundThrottling(false);
    windowRef.contentView.addChildView(view);

    view.webContents.setWindowOpenHandler(({ url }) => {
      if (validWebUrl(url)) view.webContents.loadURL(url).catch(() => {});
      return { action: 'deny' };
    });
    view.webContents.on('will-navigate', (event, url) => {
      if (!validWebUrl(url)) event.preventDefault();
    });
    view.webContents.on('did-navigate', () => {
      if (key === activeSite) announceActiveSite();
    });
    detachNetworks.set(key, attachNetwork(view.webContents, (event) => {
      store.ingestNet(Object.assign({}, event, { siteKey: key }));
    }));
  }

  panelView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload-panel.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    },
  });
  windowRef.contentView.addChildView(panelView);
  layoutViews();
  windowRef.on('resize', layoutViews);

  panelView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  store.onFlush((entries) => {
    if (panelView && !panelView.webContents.isDestroyed()) panelView.webContents.send('records:upsert', entries);
  });
  proxyManager.onStatus(sendProxyState);
  registerIpc();

  windowRef.show();
  selectSite('deepseek');
  panelView.webContents.loadFile(path.join(__dirname, 'panel.html')).catch((error) => {
    console.error('记录面板加载失败。', error && error.message ? error.message : '');
  });
}

app.whenReady().then(() => createApplicationWindow()).catch((error) => {
  console.error('AI Recorder 启动失败：', error && error.message ? error.message : '未知错误');
  app.quit();
});

app.on('before-quit', (event) => {
  if (allowQuit) return;
  event.preventDefault();
  if (shutdownStarted) return;
  shutdownStarted = true;
  const tasks = [];
  if (store) tasks.push(store.close().catch(() => {}));
  if (proxyManager) tasks.push(proxyManager.stop().catch(() => {}));
  Promise.all(tasks).finally(() => {
    for (const detach of detachNetworks.values()) {
      try { detach(); } catch (_error) {}
    }
    detachNetworks.clear();
    if (proxyLoginHandler) {
      app.removeListener('login', proxyLoginHandler);
      proxyLoginHandler = null;
    }
    for (const view of Array.from(siteViews.values()).concat(panelView ? [panelView] : [])) {
      if (view && !view.webContents.isDestroyed()) {
        try { view.webContents.destroy(); } catch (_error) {}
      }
    }
    allowQuit = true;
    app.quit();
  });
});
app.on('window-all-closed', () => app.quit());
