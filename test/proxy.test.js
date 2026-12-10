'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const { once } = require('node:events');
const { Socks5HttpBridge, normalizeProxyConfig, testSocks5Handshake } = require('../proxy/socks5-http-bridge');

async function startMockSocks5Server(expectedUsername, expectedPassword) {
  const server = net.createServer((socket) => {
    let phase = 'greeting';
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (phase === 'greeting') {
        if (buffer.length < 2) return;
        const length = buffer[1];
        if (buffer.length < 2 + length) return;
        const methods = Array.from(buffer.subarray(2, 2 + length));
        buffer = buffer.subarray(2 + length);
        if (methods.includes(2)) {
          socket.write(Buffer.from([5, 2]));
          phase = 'auth';
        } else if (methods.includes(0)) {
          socket.write(Buffer.from([5, 0]));
          phase = 'done';
        } else {
          socket.write(Buffer.from([5, 255]));
          phase = 'done';
        }
      }
      if (phase === 'auth') {
        if (buffer.length < 2) return;
        const usernameLength = buffer[1];
        const passwordLengthOffset = 2 + usernameLength;
        if (buffer.length < passwordLengthOffset + 1) return;
        const passwordLength = buffer[passwordLengthOffset];
        const totalLength = passwordLengthOffset + 1 + passwordLength;
        if (buffer.length < totalLength) return;
        const username = buffer.subarray(2, passwordLengthOffset).toString('utf8');
        const password = buffer.subarray(passwordLengthOffset + 1, totalLength).toString('utf8');
        buffer = buffer.subarray(totalLength);
        socket.write(Buffer.from([1, username === expectedUsername && password === expectedPassword ? 0 : 1]));
        phase = 'done';
      }
    });
    socket.on('error', () => {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

async function startForwardingSocks5Server() {
  const server = net.createServer((client) => {
    let phase = 'greeting';
    let buffer = Buffer.alloc(0);
    let outbound = null;

    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (phase === 'greeting') {
        if (buffer.length < 2) return;
        const methodCount = buffer[1];
        if (buffer.length < 2 + methodCount) return;
        const methods = Array.from(buffer.subarray(2, 2 + methodCount));
        buffer = buffer.subarray(2 + methodCount);
        if (!methods.includes(0)) {
          client.end(Buffer.from([5, 255]));
          return;
        }
        client.write(Buffer.from([5, 0]));
        phase = 'request';
      }

      if (phase === 'request') {
        if (buffer.length < 4) return;
        const addressType = buffer[3];
        let addressLength = 0;
        if (addressType === 1) addressLength = 4;
        else if (addressType === 4) addressLength = 16;
        else if (addressType === 3) {
          if (buffer.length < 5) return;
          addressLength = 1 + buffer[4];
        } else {
          client.destroy();
          return;
        }
        const totalLength = 4 + addressLength + 2;
        if (buffer.length < totalLength) return;
        const port = buffer.readUInt16BE(totalLength - 2);
        buffer = buffer.subarray(totalLength);
        phase = 'connecting';
        outbound = net.createConnection({ host: '127.0.0.1', port });
        outbound.once('connect', () => {
          client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          if (buffer.length) outbound.write(buffer);
          buffer = Buffer.alloc(0);
          phase = 'tunnel';
          client.removeListener('data', onData);
          client.pipe(outbound);
          outbound.pipe(client);
        });
        outbound.once('error', () => client.destroy());
      }
    };

    client.on('data', onData);
    client.on('error', () => { if (outbound) outbound.destroy(); });
    client.on('close', () => { if (outbound) outbound.destroy(); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

test('代理配置验证主机、端口与认证字段', () => {
  assert.deepEqual(normalizeProxyConfig({
    host: '127.0.0.1',
    port: '1080',
    username: 'demo',
    password: 'secret',
  }), {
    host: '127.0.0.1',
    port: 1080,
    username: 'demo',
    password: 'secret',
  });
  assert.throws(() => normalizeProxyConfig({ host: '127.0.0.1', port: 70000 }), /端口/);
  assert.throws(() => normalizeProxyConfig({ host: '127.0.0.1', port: 1080, username: 'demo', password: '' }), /同时填写/);
});

test('SOCKS5 用户名密码认证握手成功，错误密码被拒绝', async (t) => {
  const mock = await startMockSocks5Server('demo', 'secret');
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));

  const valid = { host: '127.0.0.1', port: mock.port, username: 'demo', password: 'secret' };
  assert.equal(await testSocks5Handshake(valid), true);
  await assert.rejects(
    testSocks5Handshake({ ...valid, password: 'wrong' }),
    /验证失败/,
  );
});

test('HTTP 请求通过本地桥接后确实穿过 SOCKS5 TCP 隧道', async (t) => {
  const origin = http.createServer((request, response) => {
    response.end('proxied:' + request.url);
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');

  const socks = await startForwardingSocks5Server();
  const bridge = new Socks5HttpBridge({ host: '127.0.0.1', port: socks.port, username: '', password: '' });
  await bridge.start();

  t.after(async () => {
    await bridge.stop();
    await new Promise((resolve) => origin.close(resolve));
    await new Promise((resolve) => socks.server.close(resolve));
  });

  const originPort = origin.address().port;
  const result = await new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1',
      port: bridge.port,
      method: 'GET',
      path: 'http://example.test:' + originPort + '/hello?x=1',
      headers: { host: 'example.test:' + originPort },
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    request.on('error', reject);
    request.end();
  });

  assert.equal(result.status, 200);
  assert.equal(result.body, 'proxied:/hello?x=1');
});
