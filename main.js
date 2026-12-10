'use strict';

const path = require('node:path');
const fs = require('node:fs');
const {
  app, BaseWindow, WebContentsView, ipcMain, session, clipboard, dialog,
} = require('electron');
const { Store } = require('./store');
const { attachNetwork } = require('./network');
const { ProxyManager } = require('./proxy/proxy-manager');

const SITES = Object.freeze({
  deepseek: 'https://chat.deepseek.com',
  gemini: 'https://gemini.google.com/app',
  chatgpt: 'https://chatgpt.com',
});
const PANEL_WIDTH = 440;

let windowRef = null;
let siteView = null;
let panelView = null;
let store = null;
let proxyManager = null;
let detachNetwork = null;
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

function isSiteSender(event) {
  return Boolean(siteView && event.sender === siteView.webContents);
}

function sendProxyState(state) {
  if (panelView && !panelView.webContents.isDestroyed()) {
    panelView.webContents.send('proxy:status', state);
  }
}

function layoutViews() {
  if (!windowRef || !siteView || !panelView) return;
  const bounds = windowRef.getContentBounds();
  const panelWidth = Math.min(PANEL_WIDTH, Math.max(360, Math.floor(bounds.width * 0.45)));
  const siteWidth = Math.max(320, bounds.width - panelWidth);
  siteView.setBounds({ x: 0, y: 0, width: siteWidth, height: bounds.height });
  panelView.setBounds({ x: siteWidth, y: 0, width: Math.max(0, bounds.width - siteWidth), height: bounds.height });
}

function registerProxyAuthentication() {
  if (proxyLoginHandler) app.removeListener('login', proxyLoginHandler);
  proxyLoginHandler = (event, webContents, details, authInfo, callback) => {
    if (!authInfo || authInfo.isProxy !== true) return;
    if (!siteView || webContents !== siteView.webContents) return;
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
    return { entries: store.all(), proxy: proxyManager.publicState() };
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
  ipcMain.on('records:copy', (event, text) => {
    if (!isPanelSender(event)) return;
    clipboard.writeText(typeof text === 'string' ? text.slice(0, 50000000) : '');
  });
  ipcMain.handle('records:export', async (event, text) => {
    if (!isPanelSender(event)) throw new Error('无权导出记录。');
    if (typeof text !== 'string' || text.length > 50000000) throw new Error('导出内容过大。');
    const result = await dialog.showSaveDialog(windowRef, {
      title: '导出 AI Recorder 记录',
      defaultPath: 'ai-recorder-log.txt',
      filters: [{ name: '文本文件', extensions: ['txt'] }],
    });
    if (result.canceled || !result.filePath) return { saved: false };
    await fs.promises.writeFile(result.filePath, text, 'utf8');
    return { saved: true };
  });
  ipcMain.on('records:clear', (event) => {
    if (!isPanelSender(event)) return;
    store.clear().catch(() => {});
    if (panelView && !panelView.webContents.isDestroyed()) panelView.webContents.send('records:reset');
  });
  ipcMain.on('site:navigate', (event, key) => {
    if (!isPanelSender(event) || typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(SITES, key)) return;
    siteView.webContents.loadURL(SITES[key]).catch(() => {});
  });
  ipcMain.on('dom:update', (event, payload) => {
    if (!isSiteSender(event) || !payload || typeof payload !== 'object') return;
    let host = 'unknown';
    try { host = new URL(siteView.webContents.getURL()).hostname; } catch (_error) {}
    store.ingestDom({ id: payload.id, site: host, text: payload.text });
  });
}

async function createApplicationWindow() {
  const userData = app.getPath('userData');
  store = new Store(path.join(userData, 'log.json'));
  const siteSession = session.fromPartition('persist:site');
  proxyManager = new ProxyManager(siteSession, userData);
  registerProxyAuthentication();
  await proxyManager.initialize();

  windowRef = new BaseWindow({
    width: 1500, height: 950, minWidth: 1050, minHeight: 650,
    title: 'AI Recorder', backgroundColor: '#111827',
  });
  siteView = new WebContentsView({
    webPreferences: {
      session: siteSession,
      preload: path.join(__dirname, 'preload-site.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    },
  });
  panelView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload-panel.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    },
  });

  windowRef.contentView.addChildView(siteView);
  windowRef.contentView.addChildView(panelView);
  layoutViews();
  windowRef.on('resize', layoutViews);

  siteView.webContents.setWindowOpenHandler(({ url }) => {
    if (validWebUrl(url)) siteView.webContents.loadURL(url).catch(() => {});
    return { action: 'deny' };
  });
  siteView.webContents.on('will-navigate', (event, url) => {
    if (!validWebUrl(url)) event.preventDefault();
  });
  siteView.webContents.on('did-navigate', (_event, url) => {
    if (!panelView || panelView.webContents.isDestroyed()) return;
    let host = '';
    try { host = new URL(url).hostname; } catch (_error) {}
    panelView.webContents.send('site:changed', host);
  });
  panelView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  detachNetwork = attachNetwork(siteView.webContents, (event) => store.ingestNet(event));
  store.onFlush((entries) => {
    if (panelView && !panelView.webContents.isDestroyed()) panelView.webContents.send('records:upsert', entries);
  });
  proxyManager.onStatus(sendProxyState);
  registerIpc();

  windowRef.show();
  siteView.webContents.loadURL(SITES.deepseek).catch((error) => {
    console.error('AI 网站加载失败；请检查网络或代理设置。', error && error.message ? error.message : '');
  });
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
    if (detachNetwork) {
      try { detachNetwork(); } catch (_error) {}
      detachNetwork = null;
    }
    if (proxyLoginHandler) {
      app.removeListener('login', proxyLoginHandler);
      proxyLoginHandler = null;
    }
    for (const view of [siteView, panelView]) {
      if (view && !view.webContents.isDestroyed()) {
        try { view.webContents.destroy(); } catch (_error) {}
      }
    }
    allowQuit = true;
    app.quit();
  });
});
app.on('window-all-closed', () => app.quit());
