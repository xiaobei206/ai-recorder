'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getParser, isTarget } = require('../parsers');

test('DeepSeek SSE 追加片段会合成为正文', () => {
  const parser = getParser('https://chat.deepseek.com/api/v0/chat/completion');
  assert.equal(parser.push('data: {"p":"response/content","o":"APPEND","v":"你好"}\n'), '你好');
  assert.equal(parser.push('data: {"p":"response/content","o":"APPEND","v":"，世界"}\n'), '你好，世界');
});

test('DeepSeek 新版省略 p 续传、BATCH 与思考链 fragments 均可解析', () => {
  const parser = getParser('https://chat.deepseek.com/api/v0/chat/completion');
  parser.push('data: {"p":"response/fragments","o":"APPEND","v":[{"type":"THINK","content":"先想一下"}]}\n');
  parser.push('data: {"v":"再补充"}\n');
  parser.push('data: {"o":"BATCH","v":[{"p":"response/fragments","o":"APPEND","v":[{"type":"RESPONSE","content":"最终"}]},{"v":"回答"}]}\n');
  assert.equal(parser.finish(), '【思考过程】\n先想一下再补充\n\n【回复正文】\n最终回答');
});

test('Gemini 长度前缀 UTF-8 JSON 分块能够解析', () => {
  const parser = getParser('https://gemini.google.com/StreamGenerate');
  const payload = JSON.stringify({ candidates: [{ content: { parts: [{ text: '你好 Gemini' }] } }] });
  const frame = ")]}'\n" + Buffer.byteLength(payload, 'utf8') + '\n' + payload + '\n';
  assert.equal(parser.push(frame), '你好 Gemini');
});

test('Gemini batchexecute 内嵌 JSON 字符串能够递归解析', () => {
  const parser = getParser('https://gemini.google.com/_/BardChatUi/data/batchexecute');
  const inner = JSON.stringify({ candidates: [{ content: { parts: [{ text: '嵌套响应内容' }] } }] });
  const payload = JSON.stringify([[['wrb.fr', '', inner, null]]]);
  const frame = ")]}'\n" + Buffer.byteLength(payload, 'utf8') + '\n' + payload;
  assert.equal(parser.push(frame), '嵌套响应内容');
});

test('Gemini 网页版 wrb.fr 位置数组（rc_ 候选块）能提取正文', () => {
  const parser = getParser('https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate');
  const inner = JSON.stringify([null, ['c_1', 'r_1'], null, null, [['rc_abc123', ['这是网页版真实正文']]]]);
  const payload = JSON.stringify([[['wrb.fr', null, inner]]]);
  const frame = ")]}'\n" + payload.length + '\n' + payload + '\n';
  assert.equal(parser.push(frame), '这是网页版真实正文');
});

test('ChatGPT Responses API 的 output_text delta 字符串会按增量解析', () => {
  const parser = getParser('https://chatgpt.com/backend-api/responses');
  assert.equal(parser.push('data: {"type":"response.output_text.delta","delta":"Hello"}\n'), 'Hello');
  assert.equal(parser.push('data: {"type":"response.output_text.delta","delta":" world"}'), 'Hello');
  assert.equal(parser.finish(), 'Hello world');
});

test('ChatGPT 忽略 user 角色回显并支持 patch 数组', () => {
  const parser = getParser('https://chatgpt.com/backend-api/conversation');
  parser.push('data: {"message":{"author":{"role":"user"},"content":{"parts":["用户提问"]}}}\n');
  parser.push('data: {"o":"patch","v":[{"p":"/message/content/parts/0","o":"append","v":"助手"},{"v":"回复"}]}\n');
  assert.equal(parser.finish(), '助手回复');
});

test('网络捕获 URL 只匹配支持的 AI 接口，并覆盖新版接口路径', () => {
  assert.equal(isTarget('https://chat.deepseek.com/api/v0/chat/completion'), true);
  assert.equal(isTarget('https://example.com/api/v0/chat/completion'), false);
  assert.equal(isTarget('https://gemini.google.com/StreamGenerate'), true);
  assert.equal(isTarget('https://chatgpt.com/backend-api/responses'), true);
});
