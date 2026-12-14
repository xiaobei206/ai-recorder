'use strict';

const { ipcRenderer } = require('electron');

const SITES = Object.freeze({
  'chat.deepseek.com': '.ds-markdown, .ds-think-content',
  'gemini.google.com': 'message-content, model-thoughts',
  'chatgpt.com': '[data-message-author-role="assistant"]',
  'chat.openai.com': '[data-message-author-role="assistant"]',
});

// 接收主世界 fetch.tee() / WebSocket / EventSource Hook 转发的实时流数据
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.__aiRecorderHook !== true) return;
  if (typeof data.reqId !== 'string' || typeof data.url !== 'string') return;
  if (typeof data.chunk !== 'string' || data.chunk.length > 5 * 1024 * 1024) return;
  ipcRenderer.send('hook:net', {
    reqId: data.reqId,
    url: data.url,
    chunk: data.chunk,
    start: Boolean(data.start),
    done: Boolean(data.done),
  });
});

function startCapture() {
  const selector = SITES[location.hostname];
  if (!selector || !document.documentElement) return;

  const ids = new WeakMap();
  const lastTexts = new WeakMap();
  const sessionId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  let sequence = 0;
  let flushScheduled = false;
  const pending = new Set();

  const idOf = (element) => {
    if (ids.has(element)) return ids.get(element);
    const id = sessionId + '-' + sequence++;
    ids.set(element, id);
    return id;
  };

  const readText = (element) => {
    if (!element || element.nodeType !== 1) return '';
    return String(element.innerText || element.textContent || '').replace(/\s+$/, '');
  };

  const pushText = (element, text) => {
    if (!element || element.nodeType !== 1) return;
    const previous = lastTexts.get(element);
    if (previous === text) return;
    if (!text && (previous === undefined || previous === '')) return;
    lastTexts.set(element, text);
    ipcRenderer.send('dom:update', { id: idOf(element), text });
  };

  const push = (element) => {
    if (!element || element.nodeType !== 1) return;
    pushText(element, readText(element));
  };

  // 常规增长走 40ms 合并节流；一旦检测到文字变短、清空或突变，立刻 0ms 同步发送抢救！
  const schedulePush = (element) => {
    if (!element || element.nodeType !== 1) return;
    const current = readText(element);
    const previous = lastTexts.get(element);

    if (previous && (
      current.length < previous.length ||
      !current.startsWith(previous.slice(0, Math.min(previous.length, 32)))
    )) {
      pending.delete(element);
      pushText(element, current);
      return;
    }

    pending.add(element);
    if (flushScheduled) return;
    flushScheduled = true;
    window.setTimeout(() => {
      flushScheduled = false;
      const batch = Array.from(pending);
      pending.clear();
      for (const candidate of batch) push(candidate);
    }, 40);
  };

  // 节点被移除时直接同步读取 textContent（已脱离 DOM 时 innerText 可能为空），不进延迟队列
  const rescueRemoved = (node) => {
    if (!node || node.nodeType !== 1) return;
    if (node.matches && node.matches(selector)) {
      const text = String(node.textContent || '').replace(/\s+$/, '');
      if (text) pushText(node, text);
    }
    if (node.querySelectorAll) {
      node.querySelectorAll(selector).forEach((child) => {
        const text = String(child.textContent || '').replace(/\s+$/, '');
        if (text) pushText(child, text);
      });
    }
  };

  const collectMatches = (node) => {
    if (!node || node.nodeType !== 1) return;
    if (node.matches && node.matches(selector)) schedulePush(node);
    if (node.querySelectorAll) node.querySelectorAll(selector).forEach(schedulePush);
  };

  const findContainer = (node) => {
    const candidate = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!candidate) return null;
    if (candidate.matches && candidate.matches(selector)) return candidate;
    return candidate.closest ? candidate.closest(selector) : null;
  };

  const scan = () => {
    try {
      document.querySelectorAll(selector).forEach(push);
    } catch (_error) {}
  };

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'characterData') {
        const container = findContainer(record.target);
        if (container) {
          // 文本节点被瞬间覆写变短时，优先抢救浏览器保留的 oldValue
          const oldVal = typeof record.oldValue === 'string' ? record.oldValue.replace(/\s+$/, '') : '';
          const newVal = record.target && typeof record.target.nodeValue === 'string'
            ? record.target.nodeValue.replace(/\s+$/, '')
            : '';
          if (oldVal.length > newVal.length && oldVal.length >= 4) {
            const prevSaved = lastTexts.get(container) || '';
            if (oldVal.length > prevSaved.length) {
              pushText(container, oldVal);
            }
          }
          schedulePush(container);
        }
        continue;
      }

      const container = findContainer(record.target);
      if (container) schedulePush(container);
      if (record.type === 'childList') {
        record.addedNodes.forEach(collectMatches);
        record.removedNodes.forEach(rescueRemoved);
      }
    }
  });

  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
    characterDataOldValue: true,
  });

  scan();
  window.setInterval(scan, 250);
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', startCapture, { once: true });
} else {
  startCapture();
}
