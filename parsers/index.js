'use strict';

const { URL } = require('node:url');

function isSupportedHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'chat.deepseek.com' ||
    host.endsWith('.deepseek.com') ||
    host === 'gemini.google.com' ||
    host === 'generativelanguage.googleapis.com' ||
    host.endsWith('.clients6.google.com') ||
    host === 'chatgpt.com' ||
    host.endsWith('.chatgpt.com') ||
    host === 'chat.openai.com' ||
    host === 'api.openai.com';
}

function isTarget(url) {
  try {
    const parsed = new URL(url);
    if (!isSupportedHost(parsed.hostname)) return false;
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();

    if (host.endsWith('deepseek.com')) {
      return /\/api\/.*(completion|chat|message|response|stream)/i.test(path);
    }
    if (host === 'gemini.google.com' || host === 'generativelanguage.googleapis.com' || host.endsWith('.clients6.google.com')) {
      return /streamgenerate|batchexecute|generatecontent|generativelanguage/i.test(path) ||
        (path.includes('/data/') && parsed.searchParams.has('rpcids'));
    }
    return /\/backend-api\/.*(conversation|responses|messages|completion|stream)/i.test(path) ||
      /\/v\d+\/(chat\/completions|responses)/i.test(path) ||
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

function extractNestedStrings(node, depth = 0, out = []) {
  if (depth > 4 || node === null || node === undefined) return out;
  if (typeof node === 'string') {
    if (node.trim()) out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractNestedStrings(item, depth + 1, out);
  }
  return out;
}

function isThinkingPath(path, fragmentType) {
  const p = String(path || '');
  if (/think|reason|thought/i.test(p)) return true;
  if (/fragments/i.test(p) && String(fragmentType || '').toUpperCase() === 'THINK') return true;
  return false;
}

function collectCandidates(value, state) {
  const ctx = state && typeof state === 'object'
    ? state
    : { lastPath: '', lastOp: 'APPEND', fragmentType: '' };
  const output = [];

  const pushText = (text, mode, channel) => {
    if (typeof text !== 'string' || text.length === 0) return;
    output.push({ text, mode: mode || 'append', channel: channel || 'answer' });
  };

  const walk = (node, depth = 0) => {
    if (node === null || node === undefined || depth > 10) return;

    if (typeof node === 'string') {
      // Gemini batchexecute / StreamGenerate 会把内层 JSON 包裹成字符串
      const source = node.trim().replace(/^\)\]\}'(?:\r?\n)?/, '');
      if (depth < 10 && source.length > 1 && source.length <= 10000000 && /^[\[{]/.test(source)) {
        try {
          const embedded = JSON.parse(source);
          if (embedded && typeof embedded === 'object') walk(embedded, depth + 1);
        } catch (_error) {}
      }
      return;
    }

    if (Array.isArray(node)) {
      // Gemini 网页版 wrb.fr 位置数组候选块：["rc_xxxx", ["正文片段..."], ..., node[37]=思考链]
      if (node.length >= 2 && typeof node[0] === 'string' && /^rc_[a-zA-Z0-9_-]+$/.test(node[0])) {
        if (Array.isArray(node[37])) {
          const thoughts = extractNestedStrings(node[37]);
          if (thoughts.length) pushText(thoughts.join('\n'), 'snapshot', 'thinking');
        }
        if (Array.isArray(node[1])) {
          const parts = node[1].filter((part) => typeof part === 'string');
          if (parts.length) pushText(parts.join(''), 'snapshot', 'answer');
        }
        return;
      }
      for (const item of node) walk(item, depth + 1);
      return;
    }

    if (typeof node !== 'object') return;

    // 过滤非 assistant 角色回显（如 ChatGPT 流里回传 user 提问或 tool 数据）
    if (node.author && typeof node.author === 'object' &&
        typeof node.author.role === 'string' && node.author.role !== 'assistant') {
      return;
    }
    if (node.message && typeof node.message === 'object' && node.message.author &&
        typeof node.message.author.role === 'string' && node.message.author.role !== 'assistant') {
      return;
    }

    // OpenAI Responses API
    if (node.type === 'response.output_text.delta' && typeof node.delta === 'string') {
      pushText(node.delta, 'append', 'answer');
      return;
    }
    if (node.type === 'response.output_text.done' && typeof node.text === 'string') {
      pushText(node.text, 'snapshot', 'answer');
      return;
    }
    if ((node.type === 'response.reasoning_summary_text.delta' || node.type === 'response.reasoning_text.delta') &&
        typeof node.delta === 'string') {
      pushText(node.delta, 'append', 'thinking');
      return;
    }
    if ((node.type === 'response.reasoning_summary_text.done' || node.type === 'response.reasoning_text.done') &&
        typeof node.text === 'string') {
      pushText(node.text, 'snapshot', 'thinking');
      return;
    }
    if (node.type === 'output_text' && typeof node.text === 'string') {
      pushText(node.text, 'snapshot', 'answer');
      return;
    }

    // DeepSeek / ChatGPT 批量补丁（BATCH / patch）
    const opUpper = typeof node.o === 'string' ? node.o.toUpperCase() : '';
    if ((opUpper === 'BATCH' || opUpper === 'PATCH') && Array.isArray(node.v)) {
      for (const item of node.v) walk(item, depth + 1);
      return;
    }

    // DeepSeek fragment 新增节点（区分 THINK 与 RESPONSE）
    if (typeof node.p === 'string' && /fragments$/i.test(node.p) && Array.isArray(node.v)) {
      for (const frag of node.v) {
        if (!frag || typeof frag !== 'object') continue;
        if (typeof frag.type === 'string') ctx.fragmentType = frag.type.toUpperCase();
        ctx.lastPath = node.p + '/-1/content';
        ctx.lastOp = 'APPEND';
        if (typeof frag.content === 'string') {
          pushText(frag.content, 'append', ctx.fragmentType === 'THINK' ? 'thinking' : 'answer');
        }
      }
      return;
    }

    // 显式指定路径 p 的 JSON Patch
    if (typeof node.p === 'string') {
      ctx.lastPath = node.p;
      if (opUpper) ctx.lastOp = opUpper;
      else ctx.lastOp = 'APPEND';

      if (typeof node.v === 'string' && /content|text|parts|thought|reasoning|summary/i.test(node.p)) {
        const mode = ctx.lastOp === 'APPEND' ? 'append' : 'snapshot';
        pushText(node.v, mode, isThinkingPath(node.p, ctx.fragmentType) ? 'thinking' : 'answer');
        return;
      }
      if (node.v && typeof node.v === 'object') {
        walk(node.v, depth + 1);
        return;
      }
      return;
    }

    // 省略路径 p 的续传帧：例如 DeepSeek/ChatGPT 直接发 {"v": "续传字"} 或 {"v": [...]}
    if (node.p === undefined && Object.prototype.hasOwnProperty.call(node, 'v')) {
      if (typeof node.v === 'string') {
        const effectiveOp = opUpper || ctx.lastOp || 'APPEND';
        const effectivePath = ctx.lastPath || '';
        if (!effectivePath || /content|text|parts|thought|reasoning|summary/i.test(effectivePath)) {
          const mode = (effectiveOp === 'SET' || effectiveOp === 'REPLACE') ? 'snapshot' : 'append';
          pushText(node.v, mode, isThinkingPath(effectivePath, ctx.fragmentType) ? 'thinking' : 'answer');
          return;
        }
      } else if (Array.isArray(node.v)) {
        for (const item of node.v) walk(item, depth + 1);
        return;
      } else if (node.v && typeof node.v === 'object') {
        walk(node.v, depth + 1);
        return;
      }
    }

    // DeepSeek 单个 fragment 对象
    if (typeof node.type === 'string' && (node.type === 'THINK' || node.type === 'RESPONSE') &&
        typeof node.content === 'string') {
      ctx.fragmentType = node.type;
      pushText(node.content, 'append', node.type === 'THINK' ? 'thinking' : 'answer');
      return;
    }

    // 标准 OpenAI / DeepSeek choices 协议（含 reasoning_content）
    if (Array.isArray(node.choices)) {
      for (const choice of node.choices) {
        if (!choice || typeof choice !== 'object') continue;
        if (choice.delta && typeof choice.delta === 'object') {
          if (typeof choice.delta.reasoning_content === 'string') {
            pushText(choice.delta.reasoning_content, 'append', 'thinking');
          }
          if (typeof choice.delta.content === 'string') {
            pushText(choice.delta.content, 'append', 'answer');
          } else if (typeof choice.delta.text === 'string') {
            pushText(choice.delta.text, 'append', 'answer');
          }
        } else if (choice.message && typeof choice.message === 'object') {
          if (typeof choice.message.reasoning_content === 'string') {
            pushText(choice.message.reasoning_content, 'snapshot', 'thinking');
          }
          if (typeof choice.message.content === 'string') {
            pushText(choice.message.content, 'snapshot', 'answer');
          }
        } else if (typeof choice.text === 'string') {
          pushText(choice.text, 'snapshot', 'answer');
        }
      }
      return;
    }

    // Gemini REST candidates 协议（含 thought 标记）
    if (Array.isArray(node.candidates)) {
      for (const candidate of node.candidates) {
        const content = candidate && candidate.content;
        const parts = content && Array.isArray(content.parts) ? content.parts : [];
        const answerTexts = [];
        const thoughtTexts = [];
        for (const part of parts) {
          if (typeof part === 'string') {
            answerTexts.push(part);
          } else if (part && typeof part.text === 'string') {
            if (part.thought === true) thoughtTexts.push(part.text);
            else answerTexts.push(part.text);
          }
        }
        if (thoughtTexts.length) pushText(thoughtTexts.join(''), 'snapshot', 'thinking');
        if (answerTexts.length) pushText(answerTexts.join(''), 'snapshot', 'answer');
      }
      return;
    }

    // Anthropic / 通用 content_block_delta
    if (node.type === 'content_block_delta' && node.delta && typeof node.delta === 'object') {
      if (typeof node.delta.thinking === 'string') {
        pushText(node.delta.thinking, 'append', 'thinking');
        return;
      }
      if (typeof node.delta.text === 'string') {
        pushText(node.delta.text, 'append', 'answer');
        return;
      }
    }

    if (node.delta && typeof node.delta === 'object') {
      if (typeof node.delta.reasoning_content === 'string') {
        pushText(node.delta.reasoning_content, 'append', 'thinking');
      }
      if (typeof node.delta.content === 'string') {
        pushText(node.delta.content, 'append', 'answer');
        return;
      }
    }

    if (Array.isArray(node.content) && node.content.every((part) => typeof part === 'string')) {
      pushText(node.content.join(''), 'snapshot', 'answer');
      return;
    }

    if (node.content && typeof node.content === 'object') {
      if (node.content.content_type === 'thoughts' && Array.isArray(node.content.thoughts)) {
        const thoughts = node.content.thoughts
          .map((item) => (item && (item.content || item.summary)) || '')
          .filter(Boolean);
        if (thoughts.length) {
          pushText(thoughts.join('\n'), 'snapshot', 'thinking');
          return;
        }
      }
      if (Array.isArray(node.content.parts)) {
        const texts = node.content.parts
          .map((part) => typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : null))
          .filter((part) => part !== null);
        if (texts.length) {
          pushText(texts.join(''), 'snapshot', 'answer');
          return;
        }
      }
    }

    if (node.type && /delta$/.test(String(node.type)) && typeof node.delta === 'string') {
      const ch = /think|reason/i.test(String(node.type)) ? 'thinking' : 'answer';
      pushText(node.delta, 'append', ch);
      return;
    }

    const keys = ['response', 'message', 'content', 'modelTurn', 'turn', 'parts', 'data',
      'output', 'items', 'messages', 'results', 'result', 'fragments'];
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
    this.thinking = '';
    this.answer = '';
    this.state = { lastPath: '', lastOp: 'APPEND', fragmentType: '' };
  }

  get output() {
    if (this.thinking && this.answer) {
      return '【思考过程】\n' + this.thinking + '\n\n【回复正文】\n' + this.answer;
    }
    if (this.answer) return this.answer;
    if (this.thinking) return '【思考过程】\n' + this.thinking;
    return '';
  }

  consumeJson(source) {
    let value;
    try {
      value = JSON.parse(source);
    } catch (_error) {
      return false;
    }
    const candidates = collectCandidates(value, this.state);
    for (const candidate of candidates) {
      const target = candidate.channel === 'thinking' ? 'thinking' : 'answer';
      if (candidate.mode === 'append') {
        this[target] += candidate.text;
      } else {
        this[target] = candidate.text;
      }
    }
    return true;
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
        const count = Number(sizeText);
        if (!Number.isSafeInteger(count) || count < 1 || count > 100000000) {
          this.buffer = this.buffer.slice(newline + 1);
          continue;
        }
        const payload = this.buffer.slice(newline + 1);

        // 优先尝试按 UTF-8 字节长度切帧
        const utf8Chars = utf8PrefixLength(payload, count);
        if (utf8Chars > 0) {
          const slice = payload.slice(0, utf8Chars);
          if (this.consumeJson(slice)) {
            this.buffer = payload.slice(utf8Chars).replace(/^\r?\n/, '');
            continue;
          }
        }

        // 兼容 Google 部分接口按 UTF-16 字符数计长
        if (payload.length >= count) {
          const slice = payload.slice(0, count);
          if (this.consumeJson(slice)) {
            this.buffer = payload.slice(count).replace(/^\r?\n/, '');
            continue;
          }
          // 既不是有效 UTF-8 帧也不是有效字符帧，回退跳过长度行防止死循环
          if (utf8Chars > 0) {
            this.buffer = payload.slice(utf8Chars).replace(/^\r?\n/, '');
            continue;
          }
        }
        // 数据尚未接收完整，等待下一个 chunk
        break;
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
      for (const part of remaining.split('\n')) {
        const source = part.trim();
        if (source.startsWith('data:')) {
          const payload = source.slice(5).trim();
          if (payload && payload !== '[DONE]') this.consumeJson(payload);
        } else if (source.startsWith('{') || source.startsWith('[')) {
          this.consumeJson(source);
        }
      }
    }
    return this.output;
  }
}

function getParser(url) {
  let hostname = '';
  try { hostname = new URL(url).hostname.toLowerCase(); } catch (_error) {}
  if (hostname.endsWith('deepseek.com')) return new JsonStreamParser('sse');
  if (hostname === 'gemini.google.com' || hostname === 'generativelanguage.googleapis.com' || hostname.endsWith('.clients6.google.com')) {
    return new JsonStreamParser('length');
  }
  if (hostname === 'chatgpt.com' || hostname.endsWith('.chatgpt.com') || hostname === 'chat.openai.com' || hostname === 'api.openai.com') {
    return new JsonStreamParser('sse');
  }
  return { push: () => '', finish: () => '' };
}

module.exports = { getParser, isTarget, isSupportedHost, collectCandidates, JsonStreamParser };
