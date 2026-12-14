'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../store');

function tempDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-recorder-test-'));
}

test('原始流只追加，并能在重启后恢复', async (t) => {
  const directory = tempDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'log.json');
  const store = new Store(file);

  store.ingestNet({
    reqId: 'request-1',
    url: 'https://chat.deepseek.com/api/v0/chat/completion?token=secret',
    start: true,
    chunk: '',
    done: false,
  });
  store.ingestNet({ reqId: 'request-1', url: 'https://chat.deepseek.com/api/v0/chat/completion?token=secret', chunk: 'alpha', done: false });
  store.ingestNet({ reqId: 'request-1', url: 'https://chat.deepseek.com/api/v0/chat/completion?token=secret', chunk: ' beta', done: false });

  const raw = store.all().find((entry) => entry.key === 'raw:request-1');
  assert.equal(raw.text, 'alpha beta');
  assert.equal(raw.url.includes('secret'), false);

  await store.close();
  const restored = new Store(file);
  assert.equal(restored.all().find((entry) => entry.key === 'raw:request-1').text, 'alpha beta');
  await restored.close();
});

test('页面文本明显变短或被替换时保留旧文并标记', async (t) => {
  const directory = tempDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new Store(path.join(directory, 'log.json'));

  store.ingestDom({ id: 'message-1', site: 'chat.deepseek.com', text: 'The full answer shown on screen' });
  store.ingestDom({ id: 'message-1', site: 'chat.deepseek.com', text: 'Content was removed' });
  const entry = store.all().find((item) => item.key === 'dom:message-1');
  assert.equal(entry.text, 'The full answer shown on screen');
  assert.equal(entry.retracted, true);
  assert.equal(entry.replacement, 'Content was removed');

  store.ingestDom({ id: 'message-1', site: 'chat.deepseek.com', text: '' });
  const afterEmpty = store.all().find((item) => item.key === 'dom:message-1');
  assert.equal(afterEmpty.text, 'The full answer shown on screen');
  assert.equal(afterEmpty.retracted, true);
  assert.equal(afterEmpty.replacement, '');

  await store.clear();
  assert.equal(store.all().length, 0);
  await store.close();
});

test('三阶段切换（占位 -> 真实长正文 -> 撤回提示）时完整保留被撤回的正文', async (t) => {
  const directory = tempDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new Store(path.join(directory, 'log.json'));

  store.ingestDom({ id: 'm-3stage', site: 'chat.deepseek.com', siteKey: 'deepseek', text: '正在思考...' });
  store.ingestDom({ id: 'm-3stage', site: 'chat.deepseek.com', siteKey: 'deepseek', text: '这是流式输出的真实敏感正文第一段' });
  store.ingestDom({ id: 'm-3stage', site: 'chat.deepseek.com', siteKey: 'deepseek', text: '这是流式输出的真实敏感正文第一段，以及被撤回前的第二段核心内容' });
  store.ingestDom({ id: 'm-3stage', site: 'chat.deepseek.com', siteKey: 'deepseek', text: '你好，这个问题我暂时无法回答。' });

  const entry = store.all().find((item) => item.key === 'dom:deepseek:m-3stage');
  assert.equal(entry.retracted, true);
  assert.equal(entry.replacement, '你好，这个问题我暂时无法回答。');
  assert.ok(entry.revisions.includes('这是流式输出的真实敏感正文第一段，以及被撤回前的第二段核心内容'));
  await store.close();
});

test('CDP 与主世界 Hook 双轨捕获同一请求时自动合并为单条解析记录', async (t) => {
  const directory = tempDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new Store(path.join(directory, 'log.json'));
  const url = 'https://chat.deepseek.com/api/v0/chat/completion';

  store.ingestNet({ reqId: 'f-1', siteKey: 'deepseek', url, start: true, chunk: 'data: {"p":"response/content","o":"APPEND","v":"双轨完整"}\n', done: false, source: 'hook' });
  store.ingestNet({ reqId: 'cdp-1', siteKey: 'deepseek', url, start: true, chunk: 'data: {"p":"response/content","o":"APPEND","v":"双轨"}\n', done: false, source: 'cdp' });
  store.ingestNet({ reqId: 'f-1', siteKey: 'deepseek', url, start: false, chunk: 'data: {"v":"正文"}\n', done: true, source: 'hook' });
  store.ingestNet({ reqId: 'cdp-1', siteKey: 'deepseek', url, start: false, chunk: '', done: true, source: 'cdp' });

  const parsedEntries = store.all().filter((entry) => entry.kind === 'parsed');
  assert.equal(parsedEntries.length, 1);
  assert.equal(parsedEntries[0].text, '双轨完整正文');
  assert.equal(parsedEntries[0].retracted, false);
  await store.close();
});

test('流结束时解析没有换行结尾的最后一个 SSE 事件', async (t) => {
  const directory = tempDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new Store(path.join(directory, 'log.json'));
  const url = 'https://chatgpt.com/backend-api/responses';

  store.ingestNet({ reqId: 'final-line', url, start: true, chunk: '', done: false });
  store.ingestNet({
    reqId: 'final-line',
    url,
    chunk: 'data: {"type":"response.output_text.delta","delta":"尾部正文"}',
    done: false,
  });
  store.ingestNet({ reqId: 'final-line', url, chunk: '', done: true });

  const parsed = store.all().find((entry) => entry.key === 'parsed:final-line');
  assert.ok(parsed);
  assert.equal(parsed.text, '尾部正文');
  await store.close();
});
