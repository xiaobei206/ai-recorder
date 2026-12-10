'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { safeStorage } = require('electron');
const { Socks5HttpBridge, normalizeProxyConfig, testSocks5Handshake } = require('./socks5-http-bridge');
const { formattedProxyHost, testHttpProxy } = require('./http-proxy');

function encryptionAvailable() {
  try {
    return Boolean(safeStorage && safeStorage.isEncryptionAvailable());
  } catch (_error) {
    return false;
  }
}

function encryptSecret(value) {
  return safeStorage.encryptString(String(value)).toString('base64');
}

function decryptSecret(value) {
  return safeStorage.decryptString(Buffer.from(String(value), 'base64'));
}

class ProxyManager {
  constructor(browserSession, userDataPath) {
    this.sessions = Array.isArray(browserSession) ? browserSession : [browserSession];
    this.settingsPath = path.join(userDataPath, 'settings.json');
    this.bridge = null;
    this.config = { enabled: false, type: 'socks5', host: '', port: 1080, username: '', password: '' };
    this.status = '直连模式';
    this.needsCredentials = false;
    this.listeners = new Set();
  }

  onStatus(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify() {
    const state = this.publicState();
    for (const listener of this.listeners) {
      try { listener(state); } catch (_error) {}
    }
  }

  publicState() {
    return {
      enabled: Boolean(this.config.enabled),
      type: this.config.type || 'socks5',
      host: this.config.host || '',
      port: Number(this.config.port || 1080),
      username: this.config.username || '',
      hasCredentials: Boolean(this.config.username && this.config.password),
      needsCredentials: this.needsCredentials,
      status: this.status,
    };
  }

  getAuthCredentials() {
    if (!this.config.enabled || this.config.type !== 'http' ||
        !this.config.username || !this.config.password) return null;
    return { username: this.config.username, password: this.config.password };
  }

  async readSettings() {
    try {
      const raw = JSON.parse(await fs.promises.readFile(this.settingsPath, 'utf8'));
      let username = '';
      let password = '';
      if (raw.usernameEncrypted && raw.passwordEncrypted && encryptionAvailable()) {
        try {
          username = decryptSecret(raw.usernameEncrypted);
          password = decryptSecret(raw.passwordEncrypted);
        } catch (_error) {
          this.needsCredentials = true;
        }
      } else if (raw.hasCredentials) {
        this.needsCredentials = true;
      }
      return {
        enabled: raw.enabled === true,
        type: raw.type === 'http' ? 'http' : 'socks5',
        host: String(raw.host || ''),
        port: Number(raw.port || 1080),
        username,
        password,
        hasCredentials: raw.hasCredentials === true,
      };
    } catch (_error) {
      return null;
    }
  }

  async persistSettings(config, enabled) {
    let warning = '';
    const hasCredentials = Boolean(config.username && config.password);
    const canEncrypt = encryptionAvailable();
    const saved = {
      enabled: Boolean(enabled && (!hasCredentials || canEncrypt)),
      type: config.type === 'http' ? 'http' : 'socks5',
      host: config.host || '',
      port: Number(config.port || (config.type === 'http' ? 8080 : 1080)),
      hasCredentials,
      usernameEncrypted: '',
      passwordEncrypted: '',
    };
    if (hasCredentials && canEncrypt) {
      try {
        saved.usernameEncrypted = encryptSecret(config.username);
        saved.passwordEncrypted = encryptSecret(config.password);
      } catch (_error) {
        saved.enabled = false;
        warning = '代理已应用，但系统安全存储不可用，认证信息不会持久保存。';
      }
    } else if (hasCredentials) {
      warning = '代理已应用；系统安全存储不可用，认证信息仅在本次运行有效。';
    }

    try {
      await fs.promises.mkdir(path.dirname(this.settingsPath), { recursive: true });
      const temp = this.settingsPath + '.tmp';
      await fs.promises.writeFile(temp, JSON.stringify(saved, null, 2), { mode: 0o600 });
      await fs.promises.rename(temp, this.settingsPath);
    } catch (_error) {
      warning = '代理已应用，但设置文件写入失败；下次启动可能需要重新配置。';
    }
    return warning;
  }

  async initialize() {
    await Promise.all(this.sessions.map((item) => item.setProxy({ proxyRules: 'direct://' })));
    const saved = await this.readSettings();
    if (!saved) return this.publicState();

    this.config = {
      enabled: false,
      type: saved.type,
      host: saved.host,
      port: Number.isInteger(saved.port) && saved.port > 0 ? saved.port : (saved.type === 'http' ? 8080 : 1080),
      username: saved.username,
      password: saved.password,
    };

    if (saved.hasCredentials && !saved.username && !saved.password) {
      this.needsCredentials = true;
      this.status = '已保存代理地址；请重新输入认证信息后应用。';
      this.notify();
      return this.publicState();
    }

    if (!saved.enabled) {
      this.status = '直连模式';
      this.notify();
      return this.publicState();
    }

    try {
      return await this.apply({
        enabled: true,
        type: saved.type,
        host: saved.host,
        port: saved.port,
        username: saved.username,
        password: saved.password,
      }, { persist: false });
    } catch (_error) {
      this.config.enabled = false;
      this.status = '代理自动恢复失败，当前保持直连；请检查配置后重新应用。';
      await Promise.all(this.sessions.map((item) => item.setProxy({ proxyRules: 'direct://' }).catch(() => {})));
      this.notify();
      return this.publicState();
    }
  }

  async apply(input, options) {
    const opts = options || {};
    const previous = this.config;
    const requestedEnabled = input && input.enabled === true;
    const type = input && input.type === 'http' ? 'http' : ((input && input.type === 'socks5') ? 'socks5' : (previous.type || 'socks5'));

    if (!requestedEnabled) {
      const config = {
        enabled: false,
        type,
        host: String((input && input.host) || previous.host || ''),
        port: Number((input && input.port) || previous.port || (type === 'http' ? 8080 : 1080)),
        username: previous.username || '',
        password: previous.password || '',
      };
      await Promise.all(this.sessions.map((item) => item.setProxy({ proxyRules: 'direct://' })));
      await Promise.all(this.sessions.map((item) => item.closeAllConnections()));
      const oldBridge = this.bridge;
      this.bridge = null;
      if (oldBridge) await oldBridge.stop().catch(() => {});
      this.config = config;
      this.needsCredentials = false;
      this.status = '直连模式（代理已关闭）';
      if (opts.persist !== false) {
        const warning = await this.persistSettings(config, false);
        if (warning) this.status += '；' + warning;
      }
      this.notify();
      return this.publicState();
    }

    const supplied = {
      host: input.host,
      port: input.port,
      username: input.username,
      password: input.password,
    };
    if (supplied.username && !supplied.password &&
        this.config.password && supplied.username === this.config.username &&
        String(supplied.host || '').trim() === this.config.host &&
        Number(supplied.port) === this.config.port &&
        type === this.config.type) {
      supplied.password = this.config.password;
    }

    const normalized = normalizeProxyConfig(supplied);
    const config = { enabled: true, type, ...normalized };
    let nextBridge = null;
    let proxyRules = '';

    if (type === 'socks5') {
      await testSocks5Handshake(normalized);
      nextBridge = new Socks5HttpBridge(normalized);
      await nextBridge.start();
      proxyRules = 'http=127.0.0.1:' + nextBridge.port + ';https=127.0.0.1:' + nextBridge.port;
    } else {
      const result = await testHttpProxy(normalized);
      proxyRules = 'http=' + formattedProxyHost(normalized.host) + ':' + normalized.port +
        ';https=' + formattedProxyHost(normalized.host) + ':' + normalized.port;
      this.status = result.message;
    }

    try {
      await Promise.all(this.sessions.map((item) => item.setProxy({ proxyRules })));
      this.config = config;
      this.needsCredentials = false;
      await Promise.all(this.sessions.map((item) => item.closeAllConnections()));
    } catch (error) {
      if (nextBridge) await nextBridge.stop().catch(() => {});
      this.config = previous;
      throw new Error('代理设置失败：' + String(error.message || '未知错误'));
    }

    const oldBridge = this.bridge;
    this.bridge = nextBridge;
    this.config = config;
    this.needsCredentials = false;
    this.status = type === 'http' ? 'HTTP 代理已应用' : 'SOCKS5 握手成功，代理已应用';
    if (opts.persist !== false) {
      const warning = await this.persistSettings(config, true);
      if (warning) this.status += '；' + warning;
    }
    if (oldBridge) await oldBridge.stop().catch(() => {});
    this.notify();
    return this.publicState();
  }

  async test(input) {
    const type = input && input.type === 'http' ? 'http' : 'socks5';
    const config = normalizeProxyConfig(input);
    if (type === 'http') return testHttpProxy(config);
    await testSocks5Handshake(config);
    return { success: true, message: 'SOCKS5 方法协商与认证成功。' };
  }

  async stop() {
    const bridge = this.bridge;
    this.bridge = null;
    if (bridge) await bridge.stop().catch(() => {});
  }
}

module.exports = { ProxyManager };
