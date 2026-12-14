'use strict';

function defaultTime(timestamp) {
  try { return new Date(timestamp).toLocaleString(); } catch (_error) { return ''; }
}

function safeMetadata(value) {
  return String(value || '').replace(/[\r\n\t]+/g, ' ').trim();
}

function sourceFor(entry) {
  try {
    if (entry && entry.url) return new URL(entry.url).hostname;
  } catch (_error) {}
  return entry && entry.site ? entry.site : 'unknown';
}

function limitFor(options) {
  return Number.isFinite(options.maxChars) && options.maxChars > 0 ? options.maxChars : 50000000;
}

function throwIfTooLarge(total, options) {
  if (total <= limitFor(options)) return;
  throw new Error(limitFor(options) <= 5000000
    ? '当前内容超过单次复制上限，请使用“导出 TXT”或“导出 MD”。'
    : '当前记录超过 5000 万字符，无法一次性导出。');
}

function buildTextExport(entries, options = {}) {
  const current = Array.isArray(entries) ? entries : [];
  const siteLabel = options.siteLabel || 'AI';
  const formatTime = options.formatTime || defaultTime;
  const separator = '\n\n--------------------------------\n\n';
  const blocks = [];
  let total = 0;

  for (let index = 0; index < current.length; index += 1) {
    const entry = current[index];
    let block = '【' + (index + 1) + '】' + siteLabel + ' · ' +
      String(entry.site || '') + ' · ' + formatTime(entry.ts) + '\n' + String(entry.text || '');
    if (Array.isArray(entry.revisions) && entry.revisions.length > 0) {
      entry.revisions.forEach((rev, revIndex) => {
        block += '\n\n[抢救到的历史阶段 #' + (revIndex + 1) + ']\n' + String(rev || '');
      });
    }
    if (entry.retracted) block += '\n\n[检测到的替换内容]\n' + (entry.replacement || '');
    total += block.length + (index > 0 ? separator.length : 0);
    throwIfTooLarge(total, options);
    blocks.push(block);
  }
  return blocks.join(separator);
}

function longestBacktickRun(text) {
  const marker = String.fromCharCode(96);
  let longest = 0;
  let current = 0;
  for (const character of String(text || '')) {
    if (character === marker) {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return longest;
}

function buildMarkdownExport(entries, options = {}) {
  const current = Array.isArray(entries) ? entries : [];
  const siteLabel = safeMetadata(options.siteLabel || 'AI');
  const kindLabel = safeMetadata(options.kindLabel || '记录');
  const formatTime = options.formatTime || defaultTime;
  const exportedAt = options.exportedAt || formatTime(Date.now());
  const header = [
    '# AI Recorder 记录',
    '',
    '- AI：' + siteLabel,
    '- 记录类型：' + kindLabel,
    '- 导出时间：' + safeMetadata(exportedAt),
    '',
    '---',
    '',
  ].join('\n');
  const separator = '\n\n---\n\n';
  const blocks = [];
  let total = header.length;

  for (let index = 0; index < current.length; index += 1) {
    const entry = current[index];
    const source = safeMetadata(sourceFor(entry));
    const timestamp = safeMetadata(formatTime(entry.ts));
    let block = '## ' + (index + 1) + '. ' + siteLabel + ' · ' + timestamp + '\n\n' +
      '- 来源：' + source + '\n' +
      '- 时间：' + timestamp + '\n';
    if (entry.retracted) block += '- 状态：页面内容有变化或被撤回\n';
    block += '\n';

    const body = String(entry.text || '');
    if (entry.kind === 'raw') {
      const fence = String.fromCharCode(96).repeat(Math.max(3, longestBacktickRun(body) + 1));
      block += fence + '\n' + body + '\n' + fence;
    } else {
      block += body || '（该条记录为空）';
    }

    if (Array.isArray(entry.revisions) && entry.revisions.length > 0) {
      entry.revisions.forEach((rev, revIndex) => {
        block += '\n\n### 抢救到的历史阶段 #' + (revIndex + 1) + '\n\n' + String(rev || '');
      });
    }

    if (entry.retracted) {
      block += '\n\n### 检测到的替换内容\n\n' + (entry.replacement || '（没有保存替换文本）');
    }
    total += block.length + (index > 0 ? separator.length : 0);
    throwIfTooLarge(total, options);
    blocks.push(block);
  }

  const result = header + blocks.join(separator);
  throwIfTooLarge(result.length, options);
  return result;
}

const api = { buildTextExport, buildMarkdownExport, sourceFor, longestBacktickRun };
if (typeof module === 'object' && module.exports) module.exports = api;
if (typeof window !== 'undefined') window.AIRecordExport = api;
