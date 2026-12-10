'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store, siteKeyForEntry } = require('../store');

function tempDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-recorder-multi-site-'));
}

test('同名 DOM 消息和 CDP 请求在不同 AI 标签中独立保存', async (t) => {
  const directory = tempDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new Store(path.join(directory, 'log.json'));

  store.ingestDom({
    id: 'same-message-id',
    site: 'chat.deepseek.com',
    siteKey: 'deepseek',
    text: 'DeepSeek reply',
  });
  store.ingestDom({
    id: 'same-message-id',
    site: 'gemini.google.com',
    siteKey: 'gemini',
    text: 'Gemini reply',
  });

  store.ingestNet({
    reqId: 'same-request-id',
    siteKey: 'deepseek',
    url: 'https://chat.deepseek.com/api/v0/chat/completion',
    start: true,
    chunk: 'deepseek raw',
    done: false,
  });
  store.ingestNet({
    reqId: 'same-request-id',
    siteKey: 'gemini',
    url: 'https://gemini.google.com/StreamGenerate',
    start: true,
    chunk: 'gemini raw',
    done: false,
  });

  const entries = store.all();
  assert.equal(entries.find((entry) => entry.key === 'dom:deepseek:same-message-id').text, 'DeepSeek reply');
  assert.equal(entries.find((entry) => entry.key === 'dom:gemini:same-message-id').text, 'Gemini reply');
  assert.equal(entries.find((entry) => entry.key === 'raw:deepseek:same-request-id').text, 'deepseek raw');
  assert.equal(entries.find((entry) => entry.key === 'raw:gemini:same-request-id').text, 'gemini raw');

  await store.close();
});

test('只清空选中的 AI，其他 AI 和升级前的历史记录仍正确隔离', async (t) => {
  const directory = tempDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new Store(path.join(directory, 'log.json'));

  store.ingestDom({ id: 'old-deepseek', site: 'chat.deepseek.com', text: 'legacy record' });
  store.ingestDom({ id: 'gemini-1', site: 'gemini.google.com', siteKey: 'gemini', text: 'keep this' });
  assert.equal(siteKeyForEntry({ site: 'chat.deepseek.com', url: '' }), 'deepseek');
  assert.equal(siteKeyForEntry({ site: 'gemini.google.com', url: '' }), 'gemini');

  await store.clearSite('deepseek');
  const remaining = store.all();
  assert.equal(remaining.some((entry) => entry.text === 'legacy record'), false);
  assert.equal(remaining.some((entry) => entry.text === 'keep this'), true);
  await store.close();
});
