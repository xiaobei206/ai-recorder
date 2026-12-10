'use strict';

const { ipcRenderer } = require('electron');

const SITES = Object.freeze({
  'chat.deepseek.com': '.ds-markdown',
  'gemini.google.com': 'message-content',
  'chatgpt.com': '[data-message-author-role="assistant"]',
  'chat.openai.com': '[data-message-author-role="assistant"]',
});

function startCapture() {
  const selector = SITES[location.hostname];
  if (!selector || !document.documentElement) return;

  const ids = new WeakMap();
  const lastTexts = new WeakMap();
  const sessionId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  let sequence = 0;

  const idOf = (element) => {
    if (ids.has(element)) return ids.get(element);
    const id = sessionId + '-' + sequence++;
    ids.set(element, id);
    return id;
  };

  const push = (element) => {
    if (!element || element.nodeType !== 1) return;
    const text = String(element.innerText || element.textContent || '').replace(/\s+$/, '');
    const previous = lastTexts.get(element);
    if (previous === text) return;
    if (!text && (previous === undefined || previous === '')) return;
    lastTexts.set(element, text);
    ipcRenderer.send('dom:update', { id: idOf(element), text });
  };

  const scan = () => {
    try {
      document.querySelectorAll(selector).forEach(push);
    } catch (_error) {}
  };

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      record.removedNodes.forEach((node) => {
        if (!node || node.nodeType !== 1) return;
        if (node.matches && node.matches(selector)) push(node);
        if (node.querySelectorAll) node.querySelectorAll(selector).forEach(push);
      });
    }
    scan();
  });

  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
  });
  window.setInterval(scan, 250);
  scan();
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', startCapture, { once: true });
} else {
  startCapture();
}
