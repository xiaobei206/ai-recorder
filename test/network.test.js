'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { attachNetwork } = require('../network');

class MockDebugger extends EventEmitter {
  constructor(bufferedText) {
    super();
    this.attached = false;
    this.bufferedText = bufferedText;
  }

  attach() { this.attached = true; }
  isAttached() { return this.attached; }
  detach() { this.attached = false; }

  sendCommand(method) {
    if (method === 'Network.enable') return Promise.resolve({});
    if (method === 'Network.streamResourceContent') {
      return new Promise((resolve) => {
        setImmediate(() => resolve({ bufferedData: Buffer.from(this.bufferedText, 'utf8').toString('base64') }));
      });
    }
    if (method === 'Network.getResponseBody') return Promise.resolve({ body: '', base64Encoded: false });
    return Promise.resolve({});
  }
}

test('network capture emits buffered bytes before queued live response chunks', async () => {
  const first = 'data: {"p":"response/content","o":"APPEND","v":"first"}\n';
  const second = 'data: {"p":"response/content","o":"APPEND","v":"second"}\n';
  const debuggerApi = new MockDebugger(first);
  const events = [];
  const detach = attachNetwork({ debugger: debuggerApi }, (event) => events.push(event));

  debuggerApi.emit('message', {}, 'Network.responseReceived', {
    requestId: 'req-1',
    response: { url: 'https://chat.deepseek.com/api/v0/chat/completion', mimeType: 'text/event-stream' },
  });
  // Simulate a live event arriving before the stream command's bufferedData result.
  debuggerApi.emit('message', {}, 'Network.dataReceived', {
    requestId: 'req-1',
    data: Buffer.from(second, 'utf8').toString('base64'),
  });

  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  debuggerApi.emit('message', {}, 'Network.loadingFinished', { requestId: 'req-1' });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const chunks = events.filter((event) => event.chunk).map((event) => event.chunk);
  assert.equal(chunks.join(''), first + second);
  assert.equal(events[0].start, true);
  assert.equal(events[events.length - 1].done, true);
  detach();
});
