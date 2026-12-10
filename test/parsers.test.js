'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getParser, isTarget } = require('../parsers');

test('DeepSeek SSE 追加片段会合成为正文', () => {
  const parser = getParser('https://chat.deepseek.com/api/v0/chat/completion');
  assert.equal(parser.push('data: {"p":"response/content","o":"APPEND","v":"你好"}\n'), '你好');
  assert.equal(parser.push('data: {"p":"response/content","o":"APPEND","v":"，世界"}\n'), '你好，世界');
});

test('Gemini 长度前缀 UTF-8 JSON 分块能够解析', () => {
  const parser = getParser('https://gemini.google.com/StreamGenerate');
  const payload = JSON.stringify({ candidates: [{ content: { parts: [{ text: '你好 Gemini' }] } }] });
  const frame = ")]}'\n" + Buffer.byteLength(payload, 'utf8') + '\n' + payload + '\n';
  assert.equal(parser.push(frame), '你好 Gemini');
});

test('网络捕获 URL 仅匹配已知 AI 接口', () => {
  assert.equal(isTarget('https://chat.deepseek.com/api/v0/chat/completion'), true);
  assert.equal(isTarget('https://example.com/api/v0/chat/completion'), false);
  assert.equal(isTarget('https://gemini.google.com/StreamGenerate'), true);
});
