'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getParser } = require('./parsers');

const SITE_KEYS = new Set(['deepseek', 'gemini', 'chatgpt']);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function sanitizedUrl(value) {
  try {
    const url = new URL(String(value));
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch (_error) {
    return '';
  }
}

function siteKeyForEntry(entry) {
  if (entry && SITE_KEYS.has(entry.siteKey)) return entry.siteKey;
  let host = '';
  try {
    if (entry && entry.url) host = new URL(entry.url).hostname.toLowerCase();
  } catch (_error) {}
  if (!host && entry && entry.site) host = String(entry.site).toLowerCase();
  if (host === 'chat.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek';
  if (host === 'gemini.google.com') return 'gemini';
  if (host === 'chatgpt.com' || host === 'chat.openai.com' || host.endsWith('.chatgpt.com')) return 'chatgpt';
  return '';
}

function commonPrefixLength(left, right) {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.entries = new Map();
    this.parsers = new Map();
    this.dirty = new Set();
    this.listeners = new Set();
    this.flushTimer = null;
    this.saveTimer = null;
    this.savePromise = Promise.resolve();

    try {
      const content = fs.readFileSync(this.filePath, 'utf8');
      const saved = JSON.parse(content);
      if (Array.isArray(saved)) {
        for (const entry of saved) {
          if (entry && typeof entry.key === 'string' && typeof entry.text === 'string') {
            this.entries.set(entry.key, entry);
          }
        }
      }
    } catch (_error) {
      // 首次启动、空文件或损坏的旧文件均不应阻止应用启动。
    }
  }

  all() {
    return Array.from(this.entries.values()).map(clone).sort((a, b) => a.ts - b.ts);
  }

  onFlush(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  touch(entry) {
    entry.updatedAt = Date.now();
    this.dirty.add(entry.key);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 100);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 1000);
  }

  flush() {
    this.flushTimer = null;
    const keys = Array.from(this.dirty);
    this.dirty.clear();
    const changed = keys.map((key) => this.entries.get(key)).filter(Boolean).map(clone);
    if (changed.length) {
      for (const listener of this.listeners) {
        try { listener(changed); } catch (_error) {}
      }
    }
  }

  save() {
    const payload = JSON.stringify(this.all(), null, 2);
    const filePath = this.filePath;
    this.savePromise = this.savePromise.catch(() => {}).then(async () => {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      const tempPath = filePath + '.tmp';
      await fs.promises.writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(tempPath, filePath);
    }).catch((error) => {
      console.error('AI Recorder 保存记录失败：', error && error.message ? error.message : '未知错误');
    });
    return this.savePromise;
  }

  flushSync() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tempPath = this.filePath + '.tmp';
    fs.writeFileSync(tempPath, JSON.stringify(this.all(), null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, this.filePath);
  }

  close() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.flushTimer = null;
    this.saveTimer = null;
    this.flush();
    const payload = JSON.stringify(this.all(), null, 2);
    const filePath = this.filePath;
    this.savePromise = this.savePromise.catch(() => {}).then(async () => {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      const tempPath = filePath + '.close.tmp';
      await fs.promises.writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(tempPath, filePath);
    });
    return this.savePromise;
  }

  clear() {
    this.entries.clear();
    this.parsers.clear();
    this.dirty.clear();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.flushTimer = null;
    this.saveTimer = null;
    return this.save();
  }

  clearSite(siteKey) {
    if (!SITE_KEYS.has(siteKey)) return Promise.reject(new Error('无效的 AI 标签。'));
    for (const [key, entry] of this.entries) {
      if (siteKeyForEntry(entry) === siteKey) {
        this.entries.delete(key);
        this.dirty.delete(key);
      }
    }
    const parserPrefix = siteKey + ':';
    for (const key of this.parsers.keys()) {
      if (key.startsWith(parserPrefix)) this.parsers.delete(key);
    }
    if (!this.dirty.size && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    return this.save();
  }

  getEntry(key, kind, site, url, siteKey) {
    let entry = this.entries.get(key);
    if (!entry) {
      const now = Date.now();
      entry = {
        key,
        kind,
        site: String(site || 'unknown'),
        url: sanitizedUrl(url || ''),
        text: '',
        ts: now,
        updatedAt: now,
        retracted: false,
        replacement: '',
      };
      this.entries.set(key, entry);
    }
    if (SITE_KEYS.has(siteKey)) entry.siteKey = siteKey;
    return entry;
  }

  monotonic(entry, incoming, allowEmpty) {
    if (typeof incoming !== 'string' || incoming === entry.text) return;
    if (incoming.length === 0) {
      if (allowEmpty && entry.text.length > 0) {
        entry.retracted = true;
        entry.replacement = '';
      }
      return;
    }
    if (!entry.text) {
      entry.text = incoming;
      return;
    }

    const common = commonPrefixLength(entry.text, incoming);
    const similarEnough = common >= Math.min(entry.text.length, incoming.length) * 0.5;
    if (incoming.length >= entry.text.length && common >= entry.text.length * 0.5) {
      entry.text = incoming;
      return;
    }
    if (incoming.length < entry.text.length * 0.8 || !similarEnough) {
      entry.retracted = true;
      entry.replacement = incoming;
    }
  }

  ingestDom(payload) {
    if (!payload || typeof payload.id !== 'string' || payload.id.length > 300 ||
        typeof payload.text !== 'string' || payload.text.length > 10000000) return;
    const siteKey = SITE_KEYS.has(payload.siteKey) ? payload.siteKey : '';
    const key = siteKey ? 'dom:' + siteKey + ':' + payload.id : 'dom:' + payload.id;
    const existing = this.entries.get(key);
    if (!payload.text && !existing) return;
    const entry = this.getEntry(key, 'dom', payload.site, '', siteKey);
    this.monotonic(entry, payload.text, true);
    this.touch(entry);
  }

  ingestNet(event) {
    if (!event || typeof event.reqId !== 'string' || event.reqId.length > 300 ||
        typeof event.url !== 'string') return;
    const url = sanitizedUrl(event.url);
    let host = 'unknown';
    try { host = new URL(url).hostname; } catch (_error) {}
    const siteKey = SITE_KEYS.has(event.siteKey) ? event.siteKey : '';
    const requestKey = siteKey ? siteKey + ':' + event.reqId : event.reqId;
    const raw = this.getEntry('raw:' + requestKey, 'raw', host, url, siteKey);

    if (event.start && !this.parsers.has(requestKey)) {
      this.parsers.set(requestKey, getParser(event.url));
    }

    if (typeof event.chunk === 'string' && event.chunk.length > 0) {
      raw.text += event.chunk;
      const parser = this.parsers.get(requestKey);
      if (parser) {
        try {
          const parsed = parser.push(event.chunk);
          if (typeof parsed === 'string' && parsed.length > 0) {
            const parsedEntry = this.getEntry('parsed:' + requestKey, 'parsed', host, url, siteKey);
            this.monotonic(parsedEntry, parsed, false);
            this.touch(parsedEntry);
          }
        } catch (_error) {
          // 解析器故障不得影响原始流记录。
        }
      }
    }

    if (event.done) {
      const parser = this.parsers.get(requestKey);
      if (parser && typeof parser.finish === 'function') {
        try {
          const parsed = parser.finish();
          if (typeof parsed === 'string' && parsed.length > 0) {
            const parsedEntry = this.getEntry('parsed:' + requestKey, 'parsed', host, url, siteKey);
            this.monotonic(parsedEntry, parsed, false);
            this.touch(parsedEntry);
          }
        } catch (_error) {
          // 收尾解析失败不得影响原始流记录。
        }
      }
      this.parsers.delete(requestKey);
    }
    this.touch(raw);
  }
}

module.exports = { Store, commonPrefixLength, sanitizedUrl, siteKeyForEntry };
