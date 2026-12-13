'use strict';

const { URL } = require('node:url');

function isSupportedHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'chat.deepseek.com' ||
    host === 'gemini.google.com' ||
    host === 'chatgpt.com' ||
    host.endsWith('.chatgpt.com') ||
    host === 'chat.openai.com';
}

function isTarget(url) {
  try {
    const parsed = new URL(url);
    if (!isSupportedHost(parsed.hostname)) return false;
    const path = parsed.pathname.toLowerCase();

    if (parsed.hostname.endsWith('deepseek.com')) {
      return /\/api\/.*(completion|chat|message|response|stream)/i.test(path);
    }
    if (parsed.hostname === 'gemini.google.com') {
      return /streamgenerate|batchexecute|generatecontent|generativelanguage/i.test(path) ||
        (path.includes('/data/') && parsed.searchParams.has('rpcids'));
    }
    return /\/backend-api\/.*(conversation|responses|messages|completion|stream)/i.test(path) ||
      /\/(conversation|responses)$/i.test(path);
  } catch (_error) {
    return false;
  }
}

function utf8PrefixLength(value, byteCount) {
  let chars = 0;
  let bytes = 0;
  for (const character of value) {
    const length = Buffer.byteLength(character, 'utf8');
    if (bytes + length > byteCount) break;
    bytes += length;
    chars += character.length;
  }
  return bytes === byteCount ? chars : -1;
}

function collectCandidates(value) {
  const output = [];
  const walk = (node, depth = 0) => {
    if (node === null || node === undefined || depth > 8) return;

    if (typeof node === 'string') {
      // Gemini batchexecute can wrap its JSON payload inside a JSON string.
      // Parse only JSON-looking strings to avoid treating normal prose as structure.
      const source = node.trim().replace(/^\)\]\}'(?:\r?\n)?/, '');
      if (depth < 8 && source.length > 0 && source.length <= 10000000 && /^[\[{]/.test(source)) {
        try {
          const embedded = JSON.parse(source);
          if (embedded && typeof embedded === 'object') walk(embedded, depth + 1);
        } catch (_error) {}
      }
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;

    if (node.type === 'response.output_text.delta' && typeof node.delta === 'string') {
      output.push({ text: node.delta, mode: 'append' });
      return;
    }
    if (node.type === 'response.output_text.done' && typeof node.text === 'string') {
      output.push({ text: node.text, mode: 'snapshot' });
      return;
    }
    if (node.type === 'output_text' && typeof node.text === 'string') {
      output.push({ text: node.text, mode: 'snapshot' });
      return;
    }

    if (typeof node.p === 'string' && typeof node.v === 'string' && /content|text/i.test(node.p)) {
      output.push({ text: node.v, mode: String(node.o || '').toUpperCase() === 'APPEND' ? 'append' : 'snapshot' });
      return;
    }

    if (Array.isArray(node.choices)) {
      for (const choice of node.choices) {
        if (!choice || typeof choice !== 'object') continue;
        if (choice.delta && typeof choice.delta.content === 'string') {
          output.push({ text: choice.delta.content, mode: 'append' });
        } else if (choice.delta && typeof choice.delta.text === 'string') {
          output.push({ text: choice.delta.text, mode: 'append' });
        } else if (choice.message && typeof choice.message.content === 'string') {
          output.push({ text: choice.message.content, mode: 'snapshot' });
        } else if (typeof choice.text === 'string') {
          output.push({ text: choice.text, mode: 'snapshot' });
        }
      }
      return;
    }

    if (Array.isArray(node.candidates)) {
      for (const candidate of node.candidates) {
        const content = candidate && candidate.content;
        const parts = content && Array.isArray(content.parts) ? content.parts : [];
        const texts = parts.map((part) => typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : null))
          .filter((part) => part !== null);
        if (texts.length) output.push({ text: texts.join(''), mode: 'snapshot' });
      }
      return;
    }

    if (node.type === 'content_block_delta' && node.delta && typeof node.delta.text === 'string') {
      output.push({ text: node.delta.text, mode: 'append' });
      return;
    }

    if (node.delta && typeof node.delta.content === 'string') {
      output.push({ text: node.delta.content, mode: 'append' });
      return;
    }

    if (Array.isArray(node.content) && node.content.every((part) => typeof part === 'string')) {
      output.push({ text: node.content.join(''), mode: 'snapshot' });
      return;
    }

    if (node.content && typeof node.content === 'object' && Array.isArray(node.content.parts)) {
      const texts = node.content.parts.map((part) => typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : null))
        .filter((part) => part !== null);
      if (texts.length) {
        output.push({ text: texts.join(''), mode: 'snapshot' });
        return;
      }
    }

    if (node.type && /delta$/.test(String(node.type)) && typeof node.delta === 'string') {
      output.push({ text: node.delta, mode: 'append' });
      return;
    }

    const keys = ['response', 'message', 'content', 'modelTurn', 'turn', 'parts', 'data',
      'output', 'items', 'messages', 'results', 'result'];
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(node, key)) walk(node[key], depth + 1);
    }
  };
  walk(value);
  return output;
}

class JsonStreamParser {
  constructor(mode) {
    this.mode = mode;
    this.buffer = '';
    this.output = '';
  }

  consumeJson(source) {
    let value;
    try {
      value = JSON.parse(source);
    } catch (_error) {
      return;
    }
    const candidates = collectCandidates(value);
    for (const candidate of candidates) {
      if (candidate.mode === 'append') {
        this.output += candidate.text;
      } else {
        this.output = candidate.text;
      }
    }
  }

  push(chunk) {
    this.buffer += String(chunk || '');
    if (this.mode === 'sse') {
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() || '';
      for (const source of lines) {
        const line = source.replace(/\r$/, '');
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        this.consumeJson(payload);
      }
      return this.output;
    }

    this.buffer = this.buffer.replace(/^\)\]\}'(?:\r?\n)?/, '');
    while (this.buffer.length) {
      this.buffer = this.buffer.replace(/^(?:\r?\n|\s)+/, '');
      if (!this.buffer.length) break;

      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const sizeText = this.buffer.slice(0, newline).trim();
      if (/^\d+$/.test(sizeText)) {
        const byteCount = Number(sizeText);
        if (!Number.isSafeInteger(byteCount) || byteCount < 1 || byteCount > 100000000) {
          this.buffer = this.buffer.slice(newline + 1);
          continue;
        }
        const payloadStart = newline + 1;
        const payload = this.buffer.slice(payloadStart);
        const chars = utf8PrefixLength(payload, byteCount);
        if (chars < 0) break;
        this.consumeJson(payload.slice(0, chars));
        this.buffer = payload.slice(chars).replace(/^\r?\n/, '');
        continue;
      }

      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (payload && payload !== '[DONE]') this.consumeJson(payload);
      } else if (line.startsWith('{') || line.startsWith('[')) {
        this.consumeJson(line);
      }
    }
    return this.output;
  }

  finish() {
    const remaining = this.buffer;
    this.buffer = '';
    if (this.mode === 'sse') {
      for (const source of remaining.split('\n')) {
        const line = source.replace(/\r$/, '').trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload && payload !== '[DONE]') this.consumeJson(payload);
      }
    } else {
      const source = remaining.trim();
      if (source.startsWith('data:')) {
        const payload = source.slice(5).trim();
        if (payload && payload !== '[DONE]') this.consumeJson(payload);
      } else if (source.startsWith('{') || source.startsWith('[')) {
        this.consumeJson(source);
      }
    }
    return this.output;
  }
}

function getParser(url) {
  let hostname = '';
  try { hostname = new URL(url).hostname; } catch (_error) {}
  if (hostname.endsWith('deepseek.com')) return new JsonStreamParser('sse');
  if (hostname === 'gemini.google.com') return new JsonStreamParser('length');
  if (hostname === 'chatgpt.com' || hostname.endsWith('.chatgpt.com') || hostname === 'chat.openai.com') {
    return new JsonStreamParser('sse');
  }
  return { push: () => '', finish: () => '' };
}

module.exports = { getParser, isTarget, isSupportedHost, collectCandidates, JsonStreamParser };
