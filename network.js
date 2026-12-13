'use strict';

const { isTarget, isSupportedHost } = require('./parsers');

function attachNetwork(webContents, onEvent) {
  const debuggerApi = webContents.debugger;
  const requests = new Map();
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
    if (chunk) send({ reqId: record.id, url: record.url, chunk, done: false });
  };

  const finish = async (requestId, failed) => {
    const record = requests.get(requestId);
    if (!record || record.finishing) return;
    record.finishing = true;

    // streamResourceContent may still be returning its pre-stream buffer.
    // Wait for it so buffered bytes are emitted before later dataReceived chunks.
    try { await record.streamPromise; } catch (_error) {}

    if (!record.gotChunk && !failed) {
      try {
        const response = await debuggerApi.sendCommand('Network.getResponseBody', { requestId });
        const encoded = response.base64Encoded
          ? response.body
          : Buffer.from(String(response.body || ''), 'utf8').toString('base64');
        decodeChunk(record, encoded);
      } catch (_error) {
        // Some streaming responses cannot be read after completion; keep whatever was captured.
      }
    }

    try {
      const trailing = record.decoder.decode();
      if (trailing) send({ reqId: record.id, url: record.url, chunk: trailing, done: false });
    } catch (_error) {}
    send({ reqId: record.id, url: record.url, chunk: '', done: true });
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
      send({ reqId: record.id, url: record.url, chunk: '', done: false, start: true });

      record.streamPromise = debuggerApi.sendCommand('Network.streamResourceContent', { requestId: params.requestId })
        .then((result) => {
          // CDP returns pre-stream bytes first; emit them before any queued live chunks.
          if (result && result.bufferedData) decodeChunk(record, result.bufferedData);
          record.streamReady = true;
          const queued = record.pendingChunks.splice(0);
          queued.forEach((chunk) => decodeChunk(record, chunk));
        })
        .catch(() => {
          // Older Chromium builds may not support this command. Keep data events and
          // fall back to getResponseBody at completion when no stream bytes were read.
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
      void finish(params.requestId, false);
    } else if (method === 'Network.loadingFailed') {
      void finish(params.requestId, true);
    }
  };

  debuggerApi.on('message', onMessage);
  debuggerApi.sendCommand('Network.enable').catch(() => {
    console.error('网络记录初始化失败：Chromium DevTools Protocol Network.enable 未成功。');
  });

  return () => {
    debuggerApi.removeListener('message', onMessage);
    requests.clear();
    if (attached && debuggerApi.isAttached()) {
      try { debuggerApi.detach(); } catch (_error) {}
    }
  };
}

module.exports = { attachNetwork };
