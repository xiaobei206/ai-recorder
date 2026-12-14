'use strict';

const list = document.getElementById('list');
const entries = new Map();
const nodes = new Map();
let selectedKind = 'parsed';
let selectedSite = 'deepseek';

const KIND_LABELS = { parsed: '网络解析', dom: '页面文字', raw: '原始流' };
const SITE_LABELS = { deepseek: 'DeepSeek', gemini: 'Gemini', chatgpt: 'ChatGPT' };
const SITE_KEYS = Object.keys(SITE_LABELS);

function formatTime(timestamp) {
  try { return new Date(timestamp).toLocaleString(); } catch (_error) { return ''; }
}

function siteKeyForEntry(entry) {
  if (entry && SITE_KEYS.includes(entry.siteKey)) return entry.siteKey;
  let host = '';
  try {
    if (entry && entry.url) host = new URL(entry.url).hostname.toLowerCase();
  } catch (_error) {}
  if (!host && entry && entry.site) host = String(entry.site).toLowerCase();
  if (host === 'chat.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek';
  if (host === 'gemini.google.com' || host === 'generativelanguage.googleapis.com' || host.endsWith('.clients6.google.com')) return 'gemini';
  if (host === 'chatgpt.com' || host === 'chat.openai.com' || host === 'api.openai.com' || host.endsWith('.chatgpt.com')) return 'chatgpt';
  return '';
}

function belongsToCurrentView(entry) {
  return entry.kind === selectedKind && siteKeyForEntry(entry) === selectedSite;
}

function setProxyMessage(message, isError) {
  const element = document.getElementById('proxyStatus');
  element.textContent = String(message || '');
  element.classList.toggle('error', Boolean(isError));
}

function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function buildCopyPayload(entry) {
  let text = String(entry.text || '');
  if (Array.isArray(entry.revisions) && entry.revisions.length > 0) {
    entry.revisions.forEach((rev, idx) => {
      text += '\n\n[抢救到的历史阶段 #' + (idx + 1) + ']\n' + String(rev || '');
    });
  }
  return text;
}

function createEntry(entry) {
  const root = makeElement('article', 'entry ' + entry.kind);
  root.dataset.key = entry.key;
  const heading = makeElement('div', 'entry-head');
  const meta = makeElement('div', 'entry-meta');
  const site = makeElement('span', 'entry-site');
  const labels = makeElement('div', 'entry-labels');
  const kind = makeElement('span', 'kind-badge', KIND_LABELS[entry.kind] || entry.kind);
  const retracted = makeElement('span', 'retracted-badge', '页面已撤回 / 内容有变化');
  const copyButton = makeElement('button', 'copy-one', '复制');
  const text = makeElement('pre', 'entry-text');
  const revisionsBox = makeElement('div', 'revisions');
  const replacement = makeElement('div', 'replacement');
  const replacementTitle = makeElement('span', 'replacement-title', '检测到的替换内容');
  const replacementText = makeElement('pre', 'entry-text');
  retracted.hidden = true;
  revisionsBox.hidden = true;
  replacement.hidden = true;
  replacement.append(replacementTitle, replacementText);
  labels.append(kind, retracted);
  meta.append(site, labels);
  heading.append(meta, copyButton);
  root.append(heading, text, revisionsBox, replacement);
  copyButton.addEventListener('click', async () => {
    const current = entries.get(entry.key);
    const payload = current ? buildCopyPayload(current) : '';
    if (!payload) {
      showCopyStatus('这条记录目前没有文字可复制。', true);
      return;
    }
    try {
      const result = await window.api.copy(payload);
      showCopyStatus('已复制 ' + Number(result.characters || 0).toLocaleString() + ' 个字符。', false);
    } catch (error) {
      showCopyStatus(error && error.message ? error.message : '复制失败，请重试。', true);
    }
  });
  list.appendChild(root);
  return { root, site, retracted, text, revisionsBox, replacement, replacementText, copyButton };
}

function renderEntry(entry, node) {
  node.root.className = 'entry ' + entry.kind;
  node.site.textContent = String(entry.site || SITE_LABELS[siteKeyForEntry(entry)] || 'unknown') + ' · ' + formatTime(entry.ts);
  node.text.textContent = String(entry.text || '');
  node.retracted.hidden = !entry.retracted;

  const revisions = Array.isArray(entry.revisions) ? entry.revisions : [];
  if (revisions.length > 0) {
    node.revisionsBox.hidden = false;
    node.revisionsBox.replaceChildren();
    revisions.forEach((rev, index) => {
      const item = makeElement('div', 'revision-item');
      const title = makeElement('span', 'revision-title', '抢救到的历史阶段 #' + (index + 1));
      const body = makeElement('pre', 'entry-text', String(rev || ''));
      item.append(title, body);
      node.revisionsBox.appendChild(item);
    });
  } else {
    node.revisionsBox.hidden = true;
    node.revisionsBox.replaceChildren();
  }

  node.replacement.hidden = !entry.retracted;
  node.replacementText.textContent = String(entry.replacement || '');
  const hasCopyable = Boolean(entry.text || revisions.length);
  node.copyButton.disabled = !hasCopyable;
  node.copyButton.title = hasCopyable ? '复制这条记录' : '目前没有可复制的文字';
}

function showCopyStatus(message, isError) {
  const element = document.getElementById('copyStatus');
  element.textContent = String(message || '');
  element.classList.toggle('error', Boolean(isError));
}

function updateEmpty() {
  const existing = list.querySelector('.empty');
  const visible = Array.from(entries.values()).some(belongsToCurrentView);
  if (visible) {
    if (existing) existing.remove();
    return;
  }
  const message = '还没有 ' + SITE_LABELS[selectedSite] + ' 的' + (KIND_LABELS[selectedKind] || '记录') +
    '。切换到这个 AI 并开始对话后，捕获到的内容会显示在这里。';
  if (!existing) list.appendChild(makeElement('div', 'empty', message));
  else existing.textContent = message;
}

function applyEntry(entry) {
  if (!entry || typeof entry.key !== 'string') return;
  entries.set(entry.key, entry);
  if (!belongsToCurrentView(entry)) {
    const oldNode = nodes.get(entry.key);
    if (oldNode) {
      oldNode.root.remove();
      nodes.delete(entry.key);
    }
    return;
  }
  let node = nodes.get(entry.key);
  if (!node) {
    node = createEntry(entry);
    nodes.set(entry.key, node);
  }
  renderEntry(entry, node);
}

function upsert(batch) {
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 90;
  if (Array.isArray(batch)) batch.forEach(applyEntry);
  if (nearBottom) list.scrollTop = list.scrollHeight;
  updateEmpty();
}

function refreshVisibility() {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('on', tab.dataset.kind === selectedKind);
    tab.setAttribute('aria-selected', String(tab.dataset.kind === selectedKind));
  });
  for (const [key, node] of nodes) {
    const entry = entries.get(key);
    if (!entry || !belongsToCurrentView(entry)) {
      node.root.remove();
      nodes.delete(key);
    }
  }
  for (const entry of entries.values()) {
    if (belongsToCurrentView(entry) && !nodes.has(entry.key)) applyEntry(entry);
  }
  updateEmpty();
}

function setSelectedSite(info) {
  const key = typeof info === 'string' ? info : (info && info.key);
  if (!SITE_KEYS.includes(key)) return;
  selectedSite = key;
  document.querySelectorAll('[data-nav]').forEach((button) => {
    const active = button.dataset.nav === selectedSite;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
    button.setAttribute('aria-selected', String(active));
  });
  const label = SITE_LABELS[selectedSite];
  const host = info && typeof info === 'object' ? String(info.host || '') : '';
  document.getElementById('siteBadge').textContent = host && host !== label ? label + ' · ' + host : label;
  refreshVisibility();
}

function currentTabEntries() {
  return Array.from(entries.values())
    .filter(belongsToCurrentView)
    .sort((left, right) => left.ts - right.ts);
}

function currentTabText(maxChars = 50000000) {
  return window.AIRecordExport.buildTextExport(currentTabEntries(), {
    siteLabel: SITE_LABELS[selectedSite],
    kindLabel: KIND_LABELS[selectedKind],
    formatTime: formatTime,
    maxChars: maxChars,
  });
}

function currentTabMarkdown(maxChars = 50000000) {
  return window.AIRecordExport.buildMarkdownExport(currentTabEntries(), {
    siteLabel: SITE_LABELS[selectedSite],
    kindLabel: KIND_LABELS[selectedKind],
    formatTime: formatTime,
    exportedAt: formatTime(Date.now()),
    maxChars: maxChars,
  });
}

function renderProxy(state) {
  if (!state) return;
  document.getElementById('proxyEnabled').checked = Boolean(state.enabled);
  document.getElementById('proxyType').value = state.type === 'http' ? 'http' : 'socks5';
  document.getElementById('proxyHost').value = String(state.host || '');
  document.getElementById('proxyPort').value = String(state.port || (state.type === 'http' ? 8080 : 1080));
  document.getElementById('proxyUsername').value = String(state.username || '');
  const password = document.getElementById('proxyPassword');
  password.value = '';
  password.placeholder = state.hasCredentials ? '留空沿用已保存密码' : '不需要认证时留空';
  setProxyMessage(state.status || (state.enabled ? '已启用代理' : '直连模式'), false);
}

function readProxyForm() {
  return {
    enabled: document.getElementById('proxyEnabled').checked,
    type: document.getElementById('proxyType').value,
    host: document.getElementById('proxyHost').value.trim(),
    port: document.getElementById('proxyPort').value,
    username: document.getElementById('proxyUsername').value,
    password: document.getElementById('proxyPassword').value,
  };
}

document.getElementById('proxyType').addEventListener('change', (event) => {
  const port = document.getElementById('proxyPort');
  if (port.value === '1080') port.value = event.target.value === 'http' ? '8080' : '1080';
  else if (port.value === '8080') port.value = event.target.value === 'http' ? '8080' : '1080';
});

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    selectedKind = tab.dataset.kind;
    refreshVisibility();
  });
});

document.querySelectorAll('[data-nav]').forEach((button) => {
  button.addEventListener('click', () => window.api.navigate(button.dataset.nav));
});

document.getElementById('copyAll').addEventListener('click', async () => {
  try {
    const text = currentTabText(5000000);
    if (!text.trim()) throw new Error('当前 AI 标签没有可复制的记录。');
    const result = await window.api.copy(text);
    showCopyStatus('已复制当前 AI 的 ' + Number(result.characters || 0).toLocaleString() + ' 个字符。', false);
  } catch (error) {
    showCopyStatus(error && error.message ? error.message : '复制失败，请重试。', true);
  }
});

async function exportCurrent(format) {
  try {
    const text = format === 'md' ? currentTabMarkdown(50000000) : currentTabText(50000000);
    if (!text.trim()) throw new Error('当前 AI 标签没有可导出的记录。');
    const result = await window.api.exportRecord({ text: text, format: format });
    if (result && result.saved) {
      showCopyStatus(format === 'md' ? '当前 AI 标签记录已导出为 Markdown。' : '当前 AI 标签记录已导出为 TXT。', false);
    }
  } catch (error) {
    showCopyStatus(error && error.message ? error.message : '导出失败，请检查保存位置是否可写。', true);
  }
}

document.getElementById('exportTxt').addEventListener('click', () => exportCurrent('txt'));
document.getElementById('exportMd').addEventListener('click', () => exportCurrent('md'));

document.getElementById('clear').addEventListener('click', () => {
  const message = '确定清空 ' + SITE_LABELS[selectedSite] + ' 的本地记录？其他 AI 的记录不会受到影响。';
  if (!window.confirm(message)) return;
  window.api.clear(selectedSite);
});

document.getElementById('testProxy').addEventListener('click', async () => {
  const config = readProxyForm();
  setProxyMessage('正在测试 ' + (config.type === 'http' ? 'HTTP' : 'SOCKS5') + ' 代理连接与认证……', false);
  try {
    const result = await window.api.testProxy(config);
    setProxyMessage(result.message || '代理握手成功。', false);
  } catch (error) {
    setProxyMessage(error && error.message ? error.message : '代理测试失败。', true);
  }
});

document.getElementById('applyProxy').addEventListener('click', async () => {
  const password = document.getElementById('proxyPassword');
  setProxyMessage('正在验证并应用代理……', false);
  try {
    const state = await window.api.applyProxy(readProxyForm());
    password.value = '';
    renderProxy(state);
  } catch (error) {
    setProxyMessage(error && error.message ? error.message : '代理应用失败。', true);
  }
});

window.api.onUpsert(upsert);
window.api.onReset(() => {
  list.replaceChildren();
  entries.clear();
  nodes.clear();
  updateEmpty();
});
window.api.onSiteReset((payload) => {
  if (!payload || !SITE_KEYS.includes(payload.siteKey)) return;
  for (const [key, entry] of entries) {
    if (siteKeyForEntry(entry) === payload.siteKey) {
      entries.delete(key);
      const node = nodes.get(key);
      if (node) node.root.remove();
      nodes.delete(key);
    }
  }
  updateEmpty();
});
window.api.onProxyStatus(renderProxy);
window.api.onSiteChanged(setSelectedSite);
window.api.getState().then((state) => {
  if (state && Array.isArray(state.entries)) upsert(state.entries);
  if (state) {
    setSelectedSite(state.activeSite || 'deepseek');
    renderProxy(state.proxy);
  }
}).catch(() => {
  updateEmpty();
  setProxyMessage('无法读取应用状态，请重新启动应用。', true);
});
updateEmpty();
