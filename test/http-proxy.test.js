'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { testHttpProxy, proxyAuthorization, formattedProxyHost } = require('../proxy/http-proxy');

async function startMockHttpProxy(expectedUsername, expectedPassword) {
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const header = buffer.subarray(0, end).toString('latin1');
      const match = /^Proxy-Authorization:\s*Basic\s+([^\r\n]+)/im.exec(header);
      const actual = match ? Buffer.from(match[1], 'base64').toString('utf8') : '';
      const expected = expectedUsername && expectedPassword ? expectedUsername + ':' + expectedPassword : '';
      const allowed = actual === expected;
      const status = allowed
        ? 'HTTP/1.1 200 Connection Established\r\nProxy-Agent: test\r\n\r\n'
        : 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\n\r\n';
      socket.end(status);
    });
    socket.on('error', () => {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

test('HTTP 代理支持无认证连接', async (t) => {
  const mock = await startMockHttpProxy('', '');
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const result = await testHttpProxy({ host: '127.0.0.1', port: mock.port, username: '', password: '' });
  assert.equal(result.success, true);
  assert.match(result.message, /HTTP 代理 CONNECT 握手成功/);
});

test('HTTP 代理支持可选 Basic 认证，并能拒绝错误密码', async (t) => {
  const mock = await startMockHttpProxy('alice', 'correct horse');
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const config = { host: '127.0.0.1', port: mock.port, username: 'alice', password: 'correct horse' };
  assert.equal((await testHttpProxy(config)).success, true);
  await assert.rejects(testHttpProxy({ ...config, password: 'wrong' }), /要求认证或用户名\/密码不正确/);
  assert.match(proxyAuthorization(config), /^Proxy-Authorization: Basic /);
  assert.equal(proxyAuthorization({ username: '', password: '' }), '');
});

test('HTTP 代理地址能够正确格式化 IPv4/IPv6', () => {
  assert.equal(formattedProxyHost('127.0.0.1'), '127.0.0.1');
  assert.equal(formattedProxyHost('2001:db8::1'), '[2001:db8::1]');
});
