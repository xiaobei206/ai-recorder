'use strict';

const { isTarget, isSupportedHost } = require('./parsers');

// 通过 CDP Page.addScriptToEvaluateOnNewDocument 在页面任意 JS 运行前注入主世界，
// 绕过站点 CSP，使用 ReadableStream.tee() 在字节离开网络层进入页面 JS 的同一毫秒复制流。
const MAIN_WORLD_HOOK_SCRIPT = `(() => {
  if (window.__aiRecorderHookInstalled) return;
  window.__aiRecorderHookInstalled = true;

  const host = String(location.hostname || '').toLowerCase();
  const isAllowedHost = (h) => (
    h === 'chat.deepseek.com' || h.endsWith('.deepseek.com') ||
    h === 'gemini.google.com' || h === 'generativelanguage.googleapis.com' || h.endsWith('.clients6.google.com') ||
    h === 'chatgpt.com' || h.endsWith('.chatgpt.com') || h === 'chat.openai.com' || h === 'api.openai.com'
  );
  if (!isAllowedHost(host)) return;

  const isTargetUrl = (rawUrl) => {
    try {
      const u = new URL(rawUrl, location.href);
      const h = u.hostname.toLowerCase();
      if (!isAllowedHost(h)) return false;
      const p = u.pathname.toLowerCase();
      if (h.endsWith('deepseek.com')) return /\\/api\\/.*(completion|chat|message|response|stream)/i.test(p);
      if (h === 'gemini.google.com' || h === 'generativelanguage.googleapis.com' || h.endsWith('.clients6.google.com')) {
        return /streamgenerate|batchexecute|generatecontent|generativelanguage/i.test(p) || (p.includes('/data/') && u.searchParams.has('rpcids'));
      }
      return /\\/backend-api\\/.*(conversation|responses|messages|completion|stream)/i.test(p) ||
        /\\/v\\d+\\/(chat\\/completions|responses)/i.test(p) ||
        /\\/(conversation|responses)$/i.test(p);
    } catch (_e) {
      return false;
    }
  };

  let seq = 0;
  const emit = (payload) => {
    try {
      window.postMessage(Object.assign({ __aiRecorderHook: true }, payload), location.origin);
    } catch (_e) {}
  };

  // 1. Hook window.fetch + ReadableStream.tee()
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      const promise = origFetch.apply(this, args);
      return promise.then((response) => {
        try {
          if (!response || !response.body || typeof response.clone !== 'function') return response;
          const url = response.url || (typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '');
          const ct = String(response.headers && response.headers.get('content-type') || '').toLowerCase();
          if (!ct.includes('event-stream') && !isTargetUrl(url)) return response;

          const reqId = 'f-' + Date.now().toString(36) + '-' + (++seq);
          const recorderResponse = response.clone();
          emit({ reqId, url, chunk: '', start: true, done: false });

          (async () => {
            const reader = recorderResponse.body.getReader();
            const decoder = new TextDecoder('utf-8');
            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value && value.byteLength) {
                  const text = decoder.decode(value, { stream: true });
                  if (text) emit({ reqId, url, chunk: text, start: false, done: false });
                }
              }
              const tail = decoder.decode();
              if (tail) emit({ reqId, url, chunk: tail, start: false, done: false });
            } catch (_e) {
              // 即使页面主动 abort()，前面读到的每一帧都已发出
            } finally {
              emit({ reqId, url, chunk: '', start: false, done: true });
              try { reader.releaseLock(); } catch (_e) {}
            }
          })();

          return response;
        } catch (_e) {
          return response;
        }
      });
    };
  }

  // 2. Hook window.WebSocket
  if (typeof window.WebSocket === 'function') {
    const OrigWS = window.WebSocket;
    function PatchedWebSocket(url, protocols) {
      const ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
      try {
        const parsed = new URL(String(url), location.href);
        if (isTargetUrl(parsed.toString())) {
          const reqId = 'ws-' + Date.now().toString(36) + '-' + (++seq);
          let started = false;
          ws.addEventListener('message', (event) => {
            if (typeof event.data === 'string' && event.data) {
              emit({ reqId, url: parsed.toString(), chunk: event.data + '\\n', start: !started, done: false });
              started = true;
            }
          });
          ws.addEventListener('close', () => {
            if (started) emit({ reqId, url: parsed.toString(), chunk: '', start: false, done: true });
          });
        }
      } catch (_e) {}
      return ws;
    }
    PatchedWebSocket.prototype = OrigWS.prototype;
    Object.setPrototypeOf(PatchedWebSocket, OrigWS);
    window.WebSocket = PatchedWebSocket;
  }

  // 3. Hook window.EventSource
  if (typeof window.EventSource === 'function') {
    const OrigES = window.EventSource;
    function PatchedEventSource(url, config) {
      const es = config !== undefined ? new OrigES(url, config) : new OrigES(url);
      try {
        const parsed = new URL(String(url), location.href);
        if (isTargetUrl(parsed.toString())) {
          const reqId = 'es-' + Date.now().toString(36) + '-' + (++seq);
          let started = false;
          es.addEventListener('message', (event) => {
            if (typeof event.data === 'string' && event.data) {
              emit({ reqId, url: parsed.toString(), chunk: 'data: ' + event.data + '\\n', start: !started, done: false });
              started = true;
            }
          });
          es.addEventListener('error', () => {
            if (started && es.readyState === OrigES.CLOSED) {
              emit({ reqId, url: parsed.toString(), chunk: '', start: false, done: true });
            }
          });
        }
      } catch (_e) {}
      return es;
    }
    PatchedEventSource.prototype = OrigES.prototype;
    Object.setPrototypeOf(PatchedEventSource, OrigES);
    window.EventSource = PatchedEventSource;
  }
})();`;

function attachNetwork(webContents, onEvent) {
  const debuggerApi = webContents.debugger;
  const requests = new Map();
  const webSockets = new Map();
  let attached = false;

  try {
    debuggerApi.attach('1.3');
    attached = true;
  } catch (error) {
    console.error('网络记录初始化失败：无法连接 Chromium DevTools Protocol。');
    return () => {};
  }

  const send = (event) => {
    try { onEvent(event); } catch (_error) {}
  };

  const decodeChunk = (record, base64) => {
    if (typeof base64 !== 'string' || base64.length === 0) return;
    let bytes;
    try {
      bytes = Buffer.from(base64, 'base64');
    } catch (_error) {
      return;
    }
    if (!bytes.length) return;
    record.gotChunk = true;
    let chunk = '';
    try {
      chunk = record.decoder.decode(bytes, { stream: true });
    } catch (_error) {
      chunk = '';
    }
    if (chunk) send({ reqId: record.id, url: record.url, chunk, done: false, source: 'cdp' });
  };

  const finish = async (requestId) => {
    const record = requests.get(requestId);
    if (!record || record.finishing) return;
    record.finishing = true;

    try { await record.streamPromise; } catch (_error) {}

    // 无论请求正常结束还是被中途掐断（loadingFailed），只要前面没收到流块都尝试抢救缓存响应体
    if (!record.gotChunk) {
      try {
        const response = await debuggerApi.sendCommand('Network.getResponseBody', { requestId });
        if (response && response.body) {
          const encoded = response.base64Encoded
            ? response.body
            : Buffer.from(String(response.body), 'utf8').toString('base64');
          decodeChunk(record, encoded);
        }
      } catch (_error) {
        // 部分流式响应在断开后不可再读取；保留已捕获的分块。
      }
    }

    try {
      const trailing = record.decoder.decode();
      if (trailing) send({ reqId: record.id, url: record.url, chunk: trailing, done: false, source: 'cdp' });
    } catch (_error) {}
    send({ reqId: record.id, url: record.url, chunk: '', done: true, source: 'cdp' });
    requests.delete(requestId);
  };

  const onMessage = (_event, method, params) => {
    if (!params) return;
    if (method === 'Network.responseReceived') {
      const response = params.response || {};
      let hostname = '';
      try { hostname = new URL(response.url).hostname; } catch (_error) {}
      if (!isSupportedHost(hostname)) return;
      const isEventStream = String(response.mimeType || '').toLowerCase().includes('event-stream');
      if (!isEventStream && !isTarget(response.url)) return;

      const record = {
        id: params.requestId,
        url: response.url,
        decoder: new TextDecoder('utf-8'),
        gotChunk: false,
        streamReady: false,
        pendingChunks: [],
        streamPromise: Promise.resolve(),
        finishing: false,
      };
      requests.set(params.requestId, record);
      send({ reqId: record.id, url: record.url, chunk: '', done: false, start: true, source: 'cdp' });

      record.streamPromise = debuggerApi.sendCommand('Network.streamResourceContent', { requestId: params.requestId })
        .then((result) => {
          if (result && result.bufferedData) decodeChunk(record, result.bufferedData);
          record.streamReady = true;
          const queued = record.pendingChunks.splice(0);
          queued.forEach((chunk) => decodeChunk(record, chunk));
        })
        .catch(() => {
          record.streamReady = true;
          const queued = record.pendingChunks.splice(0);
          queued.forEach((chunk) => decodeChunk(record, chunk));
        });
    } else if (method === 'Network.dataReceived') {
      const record = requests.get(params.requestId);
      if (record && typeof params.data === 'string' && params.data) {
        if (record.streamReady) decodeChunk(record, params.data);
        else record.pendingChunks.push(params.data);
      }
    } else if (method === 'Network.loadingFinished') {
      void finish(params.requestId);
    } else if (method === 'Network.loadingFailed') {
      void finish(params.requestId);
    } else if (method === 'Network.webSocketCreated') {
      let hostname = '';
      try { hostname = new URL(params.url).hostname; } catch (_error) {}
      if (!isSupportedHost(hostname)) return;
      webSockets.set(params.requestId, { url: params.url, started: false });
    } else if (method === 'Network.webSocketFrameReceived') {
      const ws = webSockets.get(params.requestId);
      const payload = params.response && typeof params.response.payloadData === 'string'
        ? params.response.payloadData
        : '';
      if (ws && payload) {
        send({
          reqId: 'ws:' + params.requestId,
          url: ws.url,
          chunk: payload + '\n',
          done: false,
          start: !ws.started,
          source: 'cdp',
        });
        ws.started = true;
      }
    } else if (method === 'Network.webSocketClosed') {
      const ws = webSockets.get(params.requestId);
      if (ws) {
        if (ws.started) {
          send({ reqId: 'ws:' + params.requestId, url: ws.url, chunk: '', done: true, source: 'cdp' });
        }
        webSockets.delete(params.requestId);
      }
    }
  };

  debuggerApi.on('message', onMessage);
  debuggerApi.sendCommand('Network.enable').catch(() => {
    console.error('网络记录初始化失败：Chromium DevTools Protocol Network.enable 未成功。');
  });
  debuggerApi.sendCommand('Page.enable')
    .then(() => debuggerApi.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: MAIN_WORLD_HOOK_SCRIPT }))
    .catch(() => {
      // 某些受限上下文下主世界脚本注入失败时，仍由 CDP 网络层 + DOM 兜底。
    });

  return () => {
    debuggerApi.removeListener('message', onMessage);
    requests.clear();
    webSockets.clear();
    if (attached && debuggerApi.isAttached()) {
      try { debuggerApi.detach(); } catch (_error) {}
    }
  };
}

module.exports = { attachNetwork };
