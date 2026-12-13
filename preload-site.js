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
  let flushScheduled = false;
  const pending = new Set();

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

  const schedulePush = (element) => {
    if (!element || element.nodeType !== 1) return;
    pending.add(element);
    if (flushScheduled) return;
    flushScheduled = true;
    window.setTimeout(() => {
      flushScheduled = false;
      const batch = Array.from(pending);
      pending.clear();
      for (const candidate of batch) push(candidate);
    }, 60);
  };

  const collectMatches = (node) => {
    if (!node || node.nodeType !== 1) return;
    if (node.matches && node.matches(selector)) schedulePush(node);
    if (node.querySelectorAll) node.querySelectorAll(selector).forEach(schedulePush);
  };

  const collectClosest = (node) => {
    const candidate = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!candidate) return;
    if (candidate.matches && candidate.matches(selector)) {
      schedulePush(candidate);
      return;
    }
    if (candidate.closest) {
      const match = candidate.closest(selector);
      if (match) schedulePush(match);
    }
  };

  const scan = () => {
    try {
      // Recheck only the site's assistant-message selector, not the whole DOM.
      document.querySelectorAll(selector).forEach(push);
    } catch (_error) {}
  };

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      collectClosest(record.target);
      if (record.type === 'childList') {
        record.addedNodes.forEach(collectMatches);
        // Preserve text if a site removes/replaces an already-rendered response.
        record.removedNodes.forEach(collectMatches);
      }
    }
  });

  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
  });

  // The mutation observer is low-latency; the 250 ms pass is a reliability
  // backstop for sites that update text without a useful observed mutation.
  scan();
  window.setInterval(scan, 250);
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', startCapture, { once: true });
} else {
  startCapture();
}
