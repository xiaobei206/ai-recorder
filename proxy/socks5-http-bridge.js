'use strict';

const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { domainToASCII } = require('node:url');

function normalizeProxyConfig(input) {
  const source = input || {};
  let host = String(source.host || '').trim();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host || /[\s/@?#]/.test(host) || host.includes('://')) {
    throw new Error('请填写有效的 SOCKS5 代理主机。');
  }
  if (net.isIP(host) === 0) {
    host = domainToASCII(host);
    const label = '(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)';
    const validDomain = new RegExp('^(?=.{1,253}$)' + label + '(?:\\.' + label + ')*$', 'i');
    if (!host || !validDomain.test(host)) throw new Error('代理主机名格式无效。');
  }

  const port = Number(source.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('代理端口必须是 1 到 65535 之间的整数。');
  }

  const username = String(source.username || '');
  const password = String(source.password || '');
  if (Boolean(username) !== Boolean(password)) {
    throw new Error('SOCKS5 用户名和密码需要同时填写。');
  }
  if (Buffer.byteLength(username, 'utf8') > 255 || Buffer.byteLength(password, 'utf8') > 255) {
    throw new Error('SOCKS5 用户名或密码过长（最多 255 字节）。');
  }

  return { host, port, username, password };
}

function waitReadable(socket) {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return reject(new Error('SOCKS5 连接已关闭。'));
    const cleanup = () => {
      socket.removeListener('readable', onReadable);
      socket.removeListener('error', onError);
      socket.removeListener('end', onClosed);
      socket.removeListener('close', onClosed);
    };
    const onReadable = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onClosed = () => {
      cleanup();
      reject(new Error('SOCKS5 代理提前关闭了连接。'));
    };
    socket.once('readable', onReadable);
    socket.once('error', onError);
    socket.once('end', onClosed);
    socket.once('close', onClosed);
    if (socket.readableLength > 0) onReadable();
  });
}

async function readExactly(socket, length) {
  let result = Buffer.alloc(0);
  while (result.length < length) {
    const chunk = socket.read(length - result.length);
    if (chunk) {
      result = result.length === 0 ? chunk : Buffer.concat([result, chunk]);
    } else {
      await waitReadable(socket);
    }
  }
  return result;
}

async function negotiateSocks5(config) {
  const socket = net.createConnection({ host: config.host, port: config.port });
  socket.setTimeout(10000, () => socket.destroy(new Error('SOCKS5 连接超时。')));
  try {
    await once(socket, 'connect');
    const hasAuth = Boolean(config.username && config.password);
    const methods = hasAuth ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));

    const selection = await readExactly(socket, 2);
    if (selection[0] !== 0x05 || selection[1] === 0xff) {
      throw new Error('SOCKS5 代理未接受可用的认证方式。');
    }
    if (selection[1] === 0x02) {
      if (!hasAuth) throw new Error('此 SOCKS5 代理要求用户名和密码。');
      const user = Buffer.from(config.username, 'utf8');
      const pass = Buffer.from(config.password, 'utf8');
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const authReply = await readExactly(socket, 2);
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
        throw new Error('SOCKS5 用户名或密码验证失败。');
      }
    } else if (selection[1] !== 0x00) {
      throw new Error('SOCKS5 代理选择了不支持的认证方式。');
    }
    socket.setTimeout(0);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function ipv6ToBuffer(address) {
  let value = address.toLowerCase();
  const halves = value.split('::');
  if (halves.length > 2) throw new Error('目标 IPv6 地址无效。');

  const parseHalf = (half) => {
    if (!half) return [];
    const segments = half.split(':');
    const result = [];
    for (const segment of segments) {
      if (segment.includes('.')) {
        const bytes = segment.split('.').map(Number);
        if (bytes.length !== 4 || bytes.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          throw new Error('目标 IPv6 地址无效。');
        }
        result.push(((bytes[0] << 8) | bytes[1]).toString(16));
        result.push(((bytes[2] << 8) | bytes[3]).toString(16));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(segment)) throw new Error('目标 IPv6 地址无效。');
        result.push(segment);
      }
    }
    return result;
  };

  const left = parseHalf(halves[0]);
  const right = parseHalf(halves.length === 2 ? halves[1] : '');
  let groups;
  if (halves.length === 1) {
    if (left.length !== 8) throw new Error('目标 IPv6 地址无效。');
    groups = left;
  } else {
    const zeros = 8 - left.length - right.length;
    if (zeros < 1) throw new Error('目标 IPv6 地址无效。');
    groups = left.concat(Array(zeros).fill('0'), right);
  }
  return Buffer.from(groups.flatMap((group) => {
    const number = parseInt(group || '0', 16);
    return [(number >> 8) & 0xff, number & 0xff];
  }));
}

function targetAddress(host) {
  let hostname = String(host || '').replace(/^\[|\]$/g, '');
  const ipVersion = net.isIP(hostname);
  if (ipVersion === 4) {
    return Buffer.concat([Buffer.from([0x01]), Buffer.from(hostname.split('.').map(Number))]);
  }
  if (ipVersion === 6) {
    return Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(hostname)]);
  }
  hostname = domainToASCII(hostname);
  const bytes = Buffer.from(hostname, 'utf8');
  if (!bytes.length || bytes.length > 255) throw new Error('目标主机名无效。');
  return Buffer.concat([Buffer.from([0x03, bytes.length]), bytes]);
}

async function connectSocks5(config, targetHost, targetPort) {
  const socket = await negotiateSocks5(config);
  try {
    const port = Number(targetPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('目标端口无效。');
    const address = targetAddress(targetHost);
    socket.write(Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00]),
      address,
      Buffer.from([(port >> 8) & 0xff, port & 0xff]),
    ]));

    const header = await readExactly(socket, 4);
    if (header[0] !== 0x05) throw new Error('SOCKS5 返回了无效响应。');
    if (header[1] !== 0x00) {
      const messages = {
        0x01: 'SOCKS5 代理拒绝了连接。',
        0x02: 'SOCKS5 代理规则禁止此连接。',
        0x03: 'SOCKS5 网络不可达。',
        0x04: 'SOCKS5 目标主机不可达。',
        0x05: 'SOCKS5 目标连接被拒绝。',
        0x06: 'SOCKS5 目标 TTL 已过期。',
        0x07: 'SOCKS5 不支持此命令。',
        0x08: 'SOCKS5 不支持此地址类型。',
      };
      throw new Error(messages[header[1]] || 'SOCKS5 连接失败。');
    }
    if (header[3] === 0x01) {
      await readExactly(socket, 4 + 2);
    } else if (header[3] === 0x04) {
      await readExactly(socket, 16 + 2);
    } else if (header[3] === 0x03) {
      const length = (await readExactly(socket, 1))[0];
      await readExactly(socket, length + 2);
    } else {
      throw new Error('SOCKS5 返回了未知地址类型。');
    }
    socket.setTimeout(0);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function testSocks5Handshake(input) {
  const config = normalizeProxyConfig(input);
  const socket = await negotiateSocks5(config);
  socket.destroy();
  return true;
}

class SocksAgent extends http.Agent {
  constructor(config) {
    super({ keepAlive: false, maxSockets: 8 });
    this.proxyConfig = config;
  }

  createConnection(options, callback) {
    connectSocks5(this.proxyConfig, options.hostname, Number(options.port || 80))
      .then((socket) => callback(null, socket))
      .catch(() => callback(new Error('经 SOCKS5 代理建立目标连接失败。')));
    return undefined;
  }
}

class Socks5HttpBridge {
  constructor(config) {
    this.config = normalizeProxyConfig(config);
    this.server = null;
    this.port = 0;
    this.clientSockets = new Set();
    this.upstreamSockets = new Set();
  }

  async start() {
    if (this.server) return this;
    const server = http.createServer((request, response) => {
      this.handleHttp(request, response);
    });
    server.on('connect', (request, socket, head) => {
      this.handleConnect(request, socket, head);
    });
    server.on('connection', (socket) => {
      this.clientSockets.add(socket);
      socket.on('close', () => this.clientSockets.delete(socket));
    });
    server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      else socket.destroy();
    });
    this.server = server;
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        this.port = server.address().port;
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });
    return this;
  }

  trackUpstream(socket) {
    this.upstreamSockets.add(socket);
    socket.on('close', () => this.upstreamSockets.delete(socket));
    return socket;
  }

  async handleConnect(request, clientSocket, head) {
    let target;
    try {
      target = new URL('http://' + String(request.url || ''));
      if (target.username || target.password || !target.hostname) throw new Error('bad target');
    } catch (_error) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    const host = target.hostname.replace(/^\[|\]$/g, '');
    const port = Number(target.port || 443);
    try {
      const upstream = this.trackUpstream(await connectSocks5(this.config, host, port));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: AI-Recorder\r\n\r\n');
      if (head && head.length) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
      clientSocket.on('error', () => upstream.destroy());
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('close', () => upstream.destroy());
      upstream.on('close', () => clientSocket.destroy());
    } catch (_error) {
      if (clientSocket.writable) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } else {
        clientSocket.destroy();
      }
    }
  }

  handleHttp(request, response) {
    let target;
    try {
      target = new URL(String(request.url || '/'), 'http://' + String(request.headers.host || ''));
      if (target.protocol !== 'http:' || target.username || target.password || !target.hostname) {
        throw new Error('unsupported target');
      }
    } catch (_error) {
      response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('仅支持标准 HTTP 代理请求。');
      return;
    }

    const headers = { ...request.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    delete headers.connection;
    headers.host = target.host;
    headers.connection = 'close';

    const agent = new SocksAgent(this.config);
    const outbound = http.request({
      hostname: target.hostname.replace(/^\[|\]$/g, ''),
      port: Number(target.port || 80),
      method: request.method,
      path: target.pathname + target.search,
      headers,
      agent,
    }, (upstreamResponse) => {
      const responseHeaders = { ...upstreamResponse.headers };
      delete responseHeaders['proxy-connection'];
      response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.statusMessage, responseHeaders);
      upstreamResponse.pipe(response);
      upstreamResponse.on('end', () => agent.destroy());
    });

    outbound.on('error', () => {
      agent.destroy();
      if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('经 SOCKS5 代理连接目标网站失败。');
    });
    request.on('aborted', () => outbound.destroy());
    response.on('close', () => {
      if (!response.writableEnded) outbound.destroy();
      agent.destroy();
    });
    request.pipe(outbound);
  }

  async stop() {
    const server = this.server;
    if (!server) return;
    this.server = null;
    for (const socket of this.clientSockets) socket.destroy();
    for (const socket of this.upstreamSockets) socket.destroy();
    this.clientSockets.clear();
    this.upstreamSockets.clear();
    await new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
    this.port = 0;
  }
}

module.exports = {
  Socks5HttpBridge,
  connectSocks5,
  normalizeProxyConfig,
  testSocks5Handshake,
};
