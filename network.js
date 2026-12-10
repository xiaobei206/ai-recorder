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

  debuggerApi.sendCommand('Network.enable').catch(() => {});

  const send = (event) => {
    try { onEvent(event); } catch (_error) {}
  };

  const decodeChunk = (record, base64) => {
    if (!base64) return;
    record.gotChunk = true;
    let chunk = '';
    try {
      chunk = record.decoder.decode(Buffer.from(base64, 'base64'), { stream: true });
    } catch (_error) {
      chunk = '';
    }
    if (chunk) send({ reqId: record.id, url: record.url, chunk, done: false });
  };

  const finish = async (requestId, failed) => {
    const record = requests.get(requestId);
    if (!record) return;
    if (!record.gotChunk && !failed) {
      try {
        const response = await debuggerApi.sendCommand('Network.getResponseBody', { requestId });
        const encoded = response.base64Encoded
          ? response.body
          : Buffer.from(String(response.body || ''), 'utf8').toString('base64');
        decodeChunk(record, encoded);
      } catch (_error) {
        // 某些流式响应无法在结束后读取正文；原始分块仍会保留。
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
      };
      requests.set(params.requestId, record);
      send({ reqId: record.id, url: record.url, chunk: '', done: false, start: true });

      debuggerApi.sendCommand('Network.streamResourceContent', { requestId: params.requestId })
        .then((result) => {
          if (result && result.bufferedData) decodeChunk(record, result.bufferedData);
        })
        .catch(() => {});
    } else if (method === 'Network.dataReceived') {
      const record = requests.get(params.requestId);
      if (record && typeof params.data === 'string' && params.data) decodeChunk(record, params.data);
    } else if (method === 'Network.loadingFinished') {
      finish(params.requestId, false);
    } else if (method === 'Network.loadingFailed') {
      finish(params.requestId, true);
    }
  };

  debuggerApi.on('message', onMessage);
  return () => {
    debuggerApi.removeListener('message', onMessage);
    requests.clear();
    if (attached && debuggerApi.isAttached()) {
      try { debuggerApi.detach(); } catch (_error) {}
    }
  };
}

module.exports = { attachNetwork };
