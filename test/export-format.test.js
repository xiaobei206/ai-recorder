'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTextExport, buildMarkdownExport } = require('../export-format');

const fixedTime = () => '2026-12-14 00:00';

test('Markdown export includes metadata, headings, changes, and readable assistant Markdown', () => {
  const result = buildMarkdownExport([{
    kind: 'parsed',
    site: 'chatgpt.com',
    url: 'https://chatgpt.com/backend-api/responses?token=private',
    ts: 1,
    text: '## Answer\n\nUseful **formatted** text.',
    retracted: true,
    replacement: 'Revised answer',
  }], {
    siteLabel: 'ChatGPT',
    kindLabel: '网络解析',
    exportedAt: '2026-12-14 00:00',
    formatTime: fixedTime,
  });
  assert.match(result, /^# AI Recorder 记录/m);
  assert.match(result, /- 记录类型：网络解析/);
  assert.match(result, /## 1\. ChatGPT/);
  assert.match(result, /Useful \*\*formatted\*\* text\./);
  assert.match(result, /### 检测到的替换内容/);
  assert.match(result, /Revised answer/);
  assert.equal(result.includes('private'), false);
});

test('Markdown export fences raw network streams without breaking embedded backticks', () => {
  const marker = String.fromCharCode(96);
  const result = buildMarkdownExport([{
    kind: 'raw',
    site: 'gemini.google.com',
    url: 'https://gemini.google.com/data/batchexecute',
    ts: 1,
    text: 'data: ' + marker.repeat(3) + 'raw' + marker.repeat(3),
    retracted: false,
    replacement: '',
  }], { siteLabel: 'Gemini', kindLabel: '原始流', exportedAt: 'now', formatTime: fixedTime });
  assert.ok(result.includes(marker.repeat(4)));
  assert.match(result, /data: /);
});

test('TXT export preserves the original plain-text layout and enforces size limits', () => {
  const entries = [{ kind: 'dom', site: 'gemini.google.com', ts: 1, text: '正文', retracted: false }];
  assert.match(buildTextExport(entries, { siteLabel: 'Gemini', formatTime: fixedTime }), /【1】Gemini/);
  assert.throws(() => buildTextExport(entries, { siteLabel: 'Gemini', formatTime: fixedTime, maxChars: 2 }), /超过单次复制上限/);
});
