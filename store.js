'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getParser } = require('./parsers');

const SITE_KEYS = new Set(['deepseek', 'gemini', 'chatgpt']);
const MAX_RAW_MEMORY_CHARS = 20 * 1024 * 1024;
const MAX_REVISIONS = 20;
const CORRELATION_WINDOW_MS = 1500;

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
  if (host === 'gemini.google.com' || host === 'generativelanguage.googleapis.com' || host.endsWith('.clients6.google.com')) return 'gemini';
  if (host === 'chatgpt.com' || host === 'chat.openai.com' || host === 'api.openai.com' || host.endsWith('.chatgpt.com')) return 'chatgpt';
  return '';
}

function commonPrefixLength(left, right) {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

function rawFilenameFor(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 24) + '.log';
}

class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.rawDir = path.join(path.dirname(filePath), 'raw-streams');
    this.entries = new Map();
    this.parsers = new Map();
    this.requestGroups = new Map();
    this.recentRequests = new Map();
    this.rawOwners = new Map();
    this.dirty = new Set();
    this.listeners = new Set();
    this.flushTimer = null;
    this.saveTimer = null;
    this.savePromise = Promise.resolve();
    this.rawWritePromise = Promise.resolve();

    try {
      const content = fs.readFileSync(this.filePath, 'utf8');
      const saved = JSON.parse(content);
      if (Array.isArray(saved)) {
        for (const entry of saved) {
          if (!entry || typeof entry.key !== 'string') continue;
          if (!Array.isArray(entry.revisions)) entry.revisions = [];
          if (entry.kind === 'raw' && entry.rawFile && !entry.text) {
            try {
              const rawPath = path.join(this.rawDir, path.basename(entry.rawFile));
              entry.text = fs.readFileSync(rawPath, 'utf8');
            } catch (_error) {
              entry.text = '';
            }
          }
          if (typeof entry.text === 'string') {
            this.entries.set(entry.key, entry);
          }
        }
      }
    } catch (_error) {
      // 首次启动、空文件或损坏的旧文件均不应阻止应用启动。
    }
  }

  all() {
    return Array.from(this.entries.values()).map((entry) => {
      const copy = clone(entry);
      delete copy.currentText;
      return copy;
    }).sort((a, b) => a.ts - b.ts);
  }

  serializeForDisk() {
    const items = Array.from(this.entries.values())
      .sort((a, b) => a.ts - b.ts)
      .map((entry) => {
        const copy = clone(entry);
        delete copy.currentText;
        if (copy.kind === 'raw' && copy.rawFile) {
          copy.text = '';
        }
        return copy;
      });
    return JSON.stringify(items, null, 2);
  }

  onFlush(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  touch(entry) {
    entry.updatedAt = Date.now();
    this.dirty.add(entry.key);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 80);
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
    const changed = keys.map((key) => this.entries.get(key)).filter(Boolean).map((entry) => {
      const copy = clone(entry);
      delete copy.currentText;
      return copy;
    });
    if (changed.length) {
      for (const listener of this.listeners) {
        try { listener(changed); } catch (_error) {}
      }
    }
  }

  appendRawFile(rawEntry, chunk) {
    if (!chunk) return;
    if (!rawEntry.rawFile) rawEntry.rawFile = rawFilenameFor(rawEntry.key);
    const targetPath = path.join(this.rawDir, rawEntry.rawFile);
    this.rawWritePromise = this.rawWritePromise.catch(() => {}).then(async () => {
      await fs.promises.mkdir(this.rawDir, { recursive: true });
      await fs.promises.appendFile(targetPath, chunk, { encoding: 'utf8', mode: 0o600 });
    }).catch((error) => {
      console.error('AI Recorder 写入原始流失败：', error && error.message ? error.message : '未知错误');
    });
  }

  unlinkRawFiles(filenames) {
    if (!filenames.length) return Promise.resolve();
    this.rawWritePromise = this.rawWritePromise.catch(() => {}).then(async () => {
      for (const name of filenames) {
        try {
          await fs.promises.unlink(path.join(this.rawDir, path.basename(name)));
        } catch (_error) {}
      }
    });
    return this.rawWritePromise;
  }

  save() {
    const payload = this.serializeForDisk();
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
    fs.mkdirSync(this.rawDir, { recursive: true });
    for (const entry of this.entries.values()) {
      if (entry.kind === 'raw' && entry.rawFile && entry.text) {
        fs.writeFileSync(path.join(this.rawDir, path.basename(entry.rawFile)), entry.text, { encoding: 'utf8', mode: 0o600 });
      }
    }
    const tempPath = this.filePath + '.tmp';
    fs.writeFileSync(tempPath, this.serializeForDisk(), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, this.filePath);
  }

  close() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.flushTimer = null;
    this.saveTimer = null;
    this.flush();
    const payload = this.serializeForDisk();
    const filePath = this.filePath;
    this.savePromise = this.savePromise.catch(() => {}).then(async () => {
      await this.rawWritePromise.catch(() => {});
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      const tempPath = filePath + '.close.tmp';
      await fs.promises.writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(tempPath, filePath);
    });
    return this.savePromise;
  }

  clear() {
    const rawFiles = [];
    for (const entry of this.entries.values()) {
      if (entry.rawFile) rawFiles.push(entry.rawFile);
    }
    this.entries.clear();
    this.parsers.clear();
    this.requestGroups.clear();
    this.recentRequests.clear();
    this.rawOwners.clear();
    this.dirty.clear();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.flushTimer = null;
    this.saveTimer = null;
    return this.unlinkRawFiles(rawFiles).then(() => this.save());
  }

  clearSite(siteKey) {
    if (!SITE_KEYS.has(siteKey)) return Promise.reject(new Error('无效的 AI 标签。'));
    const rawFiles = [];
    for (const [key, entry] of this.entries) {
      if (siteKeyForEntry(entry) === siteKey) {
        if (entry.rawFile) rawFiles.push(entry.rawFile);
        this.entries.delete(key);
        this.dirty.delete(key);
      }
    }
    const parserPrefix = siteKey + ':';
    for (const key of this.parsers.keys()) {
      if (key.startsWith(parserPrefix)) this.parsers.delete(key);
    }
    for (const key of this.requestGroups.keys()) {
      if (key.startsWith(parserPrefix)) this.requestGroups.delete(key);
    }
    for (const key of this.recentRequests.keys()) {
      if (key.startsWith(siteKey + '|')) this.recentRequests.delete(key);
    }
    for (const key of this.rawOwners.keys()) {
      if (key.startsWith(parserPrefix)) this.rawOwners.delete(key);
    }
    if (!this.dirty.size && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    return this.unlinkRawFiles(rawFiles).then(() => this.save());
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
        revisions: [],
      };
      this.entries.set(key, entry);
    }
    if (!Array.isArray(entry.revisions)) entry.revisions = [];
    if (SITE_KEYS.has(siteKey)) entry.siteKey = siteKey;
    return entry;
  }

  archiveRevision(entry, snapshot) {
    if (typeof snapshot !== 'string' || snapshot.length < 4) return;
    if (snapshot === entry.text || entry.text.startsWith(snapshot)) return;
    if (!Array.isArray(entry.revisions)) entry.revisions = [];
    const lastIndex = entry.revisions.length - 1;
    if (lastIndex >= 0) {
      const last = entry.revisions[lastIndex];
      if (last === snapshot || last.startsWith(snapshot)) return;
      if (snapshot.startsWith(last)) {
        entry.revisions[lastIndex] = snapshot;
        return;
      }
    }
    if (entry.revisions.includes(snapshot)) return;
    if (entry.revisions.length >= MAX_REVISIONS) entry.revisions.shift();
    entry.revisions.push(snapshot);
  }

  monotonic(entry, incoming, allowEmpty) {
    if (typeof incoming !== 'string') return;
    if (!Array.isArray(entry.revisions)) entry.revisions = [];

    const prev = typeof entry.currentText === 'string' ? entry.currentText : (entry.text || '');
    if (incoming === prev && incoming === entry.text) return;

    const saveRevision = (snapshot) => {
      if (typeof snapshot !== 'string' || snapshot.length < 4) return;
      if (entry.revisions.includes(snapshot)) return;
      if (entry.revisions.length >= MAX_REVISIONS) entry.revisions.shift();
      entry.revisions.push(snapshot);
    };
    const extendsText = (base, candidate) => {
      if (!base) return true;
      if (candidate.length < base.length) return false;
      const common = commonPrefixLength(base, candidate);
      return common >= Math.min(base.length, 32) ||
        (base.length >= 16 && candidate.includes(base.slice(0, Math.min(base.length, 80))));
    };

    if (incoming.length === 0) {
      if (allowEmpty && prev.length > 0) {
        saveRevision(prev);
        entry.retracted = true;
        entry.replacement = '';
        entry.currentText = '';
      }
      return;
    }

    if (!entry.text) {
      entry.text = incoming;
      entry.currentText = incoming;
      return;
    }

    // Ignore a delayed duplicate-source prefix; it is not a real retraction.
    if (!allowEmpty && incoming.length < entry.text.length && entry.text.startsWith(incoming)) return;

    const main = entry.text;
    // Normal growth of the retained answer.
    if (extendsText(main, incoming)) {
      if (prev && prev !== main && !incoming.startsWith(prev)) saveRevision(prev);
      entry.text = incoming;
      entry.currentText = incoming;
      return;
    }

    // One stream can change phases (placeholder -> answer, thinking -> answer).
    // Track the live phase separately, while keeping the longest captured text as
    // the main body so a later short moderation replacement cannot erase it.
    if (prev && extendsText(prev, incoming)) {
      if (incoming.length > entry.text.length && !incoming.startsWith(entry.text)) {
        saveRevision(entry.text);
        entry.text = incoming;
      }
      entry.currentText = incoming;
      entry.replacement = incoming;
      return;
    }

    // A shrink or a discontinuous switch is preserved as a new revision.
    saveRevision(prev);
    if (incoming.length > entry.text.length) {
      saveRevision(entry.text);
      entry.text = incoming;
    }
    entry.retracted = true;
    entry.replacement = incoming;
    entry.currentText = incoming;
  }
  resolveGroupKey(requestKey, siteKey, url, source, isStart) {
    const existing = this.requestGroups.get(requestKey);
    if (existing) return existing;

    const corrKey = siteKey + '|' + url;
    const now = Date.now();
    const recent = this.recentRequests.get(corrKey);
    if (recent && recent.source !== source && (now - recent.ts) <= CORRELATION_WINDOW_MS) {
      this.requestGroups.set(requestKey, recent.groupKey);
      this.recentRequests.delete(corrKey);
      return recent.groupKey;
    }

    this.requestGroups.set(requestKey, requestKey);
    if (isStart) {
      this.recentRequests.set(corrKey, { groupKey: requestKey, source, ts: now });
      if (this.recentRequests.size > 200) {
        for (const [key, value] of this.recentRequests) {
          if (now - value.ts > CORRELATION_WINDOW_MS * 2) this.recentRequests.delete(key);
        }
      }
    }
    return requestKey;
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
    const source = event.source === 'hook' ? 'hook' : 'cdp';
    const requestKey = (siteKey ? siteKey + ':' : '') + (source === 'hook' ? 'hook:' : '') + event.reqId;
    const groupKey = this.resolveGroupKey(requestKey, siteKey, url, source, Boolean(event.start));
    const raw = this.getEntry('raw:' + groupKey, 'raw', host, url, siteKey);

    if ((event.start || !this.parsers.has(requestKey)) && !event.done) {
      if (!this.parsers.has(requestKey)) {
        this.parsers.set(requestKey, getParser(event.url));
      }
    }

    if (typeof event.chunk === 'string' && event.chunk.length > 0) {
      // 同一请求只由率先拿到数据的轨道写 raw，避免双轨字节交错污染原始流
      const owner = raw._captureOwner;
      if (!owner || owner === requestKey) {
        if (!owner) {
          Object.defineProperty(raw, '_captureOwner', {
            value: requestKey, writable: true, configurable: true, enumerable: false,
          });
        }
        if (raw.text.length < MAX_RAW_MEMORY_CHARS) {
          raw.text += event.chunk;
        }
        this.appendRawFile(raw, event.chunk);
      }

      const parser = this.parsers.get(requestKey);
      if (parser) {
        try {
          const parsed = parser.push(event.chunk);
          if (typeof parsed === 'string' && parsed.length > 0) {
            const parsedEntry = this.getEntry('parsed:' + groupKey, 'parsed', host, url, siteKey);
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
            const parsedEntry = this.getEntry('parsed:' + groupKey, 'parsed', host, url, siteKey);
            this.monotonic(parsedEntry, parsed, false);
            this.touch(parsedEntry);
          }
        } catch (_error) {
          // 收尾解析失败不得影响原始流记录。
        }
      }
      this.parsers.delete(requestKey);
      this.requestGroups.delete(requestKey);
    }
    this.touch(raw);
  }
}

module.exports = { Store, commonPrefixLength, sanitizedUrl, siteKeyForEntry };
