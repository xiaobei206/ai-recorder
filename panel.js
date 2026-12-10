'use strict';

const list = document.getElementById('list');
const entries = new Map();
const nodes = new Map();
let selectedKind = 'parsed';
const KIND_LABELS = { parsed: '网络解析', dom: '页面文字', raw: '原始流' };

function formatTime(timestamp) {
  try { return new Date(timestamp).toLocaleString(); } catch (_error) { return ''; }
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
  const replacement = makeElement('div', 'replacement');
  const replacementTitle = makeElement('span', 'replacement-title', '检测到的替换内容');
  const replacementText = makeElement('pre', 'entry-text');
  retracted.hidden = true;
  replacement.hidden = true;
  replacement.append(replacementTitle, replacementText);
  labels.append(kind, retracted);
  meta.append(site, labels);
  heading.append(meta, copyButton);
  root.append(heading, text, replacement);
  copyButton.addEventListener('click', () => {
    const current = entries.get(entry.key);
    if (current) window.api.copy(current.text || '');
  });
  list.appendChild(root);
  return { root, site, retracted, text, replacement, replacementText };
}

function updateEmpty() {
  const existing = list.querySelector('.empty');
  const visible = Array.from(entries.values()).some((entry) => entry.kind === selectedKind);
  if (visible) {
    if (existing) existing.remove();
    return;
  }
  if (!existing) list.appendChild(makeElement('div', 'empty', '还没有' + (KIND_LABELS[selectedKind] || '记录') + '。开始一段 AI 对话后，捕获到的内容会显示在这里。'));
}

function applyEntry(entry) {
  if (!entry || typeof entry.key !== 'string') return;
  entries.set(entry.key, entry);
  let node = nodes.get(entry.key);
  if (!node) {
    node = createEntry(entry);
    nodes.set(entry.key, node);
  }
  node.root.hidden = entry.kind !== selectedKind;
  node.root.className = 'entry ' + entry.kind;
  node.site.textContent = String(entry.site || 'unknown') + ' · ' + formatTime(entry.ts);
  node.text.textContent = String(entry.text || '');
  node.retracted.hidden = !entry.retracted;
  node.replacement.hidden = !entry.retracted;
  node.replacementText.textContent = String(entry.replacement || '');
  updateEmpty();
}

function upsert(batch) {
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 90;
  if (Array.isArray(batch)) batch.forEach(applyEntry);
  if (nearBottom) list.scrollTop = list.scrollHeight;
  updateEmpty();
}

function refreshTabs() {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('on', tab.dataset.kind === selectedKind);
    tab.setAttribute('aria-selected', String(tab.dataset.kind === selectedKind));
  });
  for (const [key, node] of nodes) {
    const entry = entries.get(key);
    node.root.hidden = !entry || entry.kind !== selectedKind;
  }
  updateEmpty();
}

function currentTabText() {
  return Array.from(entries.values())
    .filter((entry) => entry.kind === selectedKind)
    .sort((left, right) => left.ts - right.ts)
    .map((entry, index) => {
      let block = '【' + (index + 1) + '】' + entry.site + ' · ' + formatTime(entry.ts) + '\n' + entry.text;
      if (entry.retracted) block += '\n\n[检测到的替换内容]\n' + (entry.replacement || '');
      return block;
    })
    .join('\n\n--------------------------------\n\n');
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
  tab.addEventListener('click', () => { selectedKind = tab.dataset.kind; refreshTabs(); });
});
document.querySelectorAll('[data-nav]').forEach((button) => {
  button.addEventListener('click', () => window.api.navigate(button.dataset.nav));
});
document.getElementById('copyAll').addEventListener('click', () => window.api.copy(currentTabText()));
document.getElementById('export').addEventListener('click', async () => {
  try {
    const result = await window.api.exportTxt(currentTabText());
    if (result && result.saved) setProxyMessage('当前标签记录已导出。', false);
  } catch (_error) {
    setProxyMessage('导出失败，请检查保存位置是否可写。', true);
  }
});
document.getElementById('clear').addEventListener('click', () => {
  if (!window.confirm('确定清空本机保存的全部记录？此操作无法撤回。')) return;
  window.api.clear();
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
window.api.onProxyStatus(renderProxy);
window.api.onSiteChanged((host) => { document.getElementById('siteBadge').textContent = host || '等待页面'; });
window.api.getState().then((state) => {
  if (state && Array.isArray(state.entries)) upsert(state.entries);
  if (state) renderProxy(state.proxy);
}).catch(() => {
  updateEmpty();
  setProxyMessage('无法读取应用状态，请重新启动应用。', true);
});
updateEmpty();
