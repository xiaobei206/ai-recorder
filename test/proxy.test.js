'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { normalizeProxyConfig, testSocks5Handshake } = require('../proxy/socks5-http-bridge');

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
