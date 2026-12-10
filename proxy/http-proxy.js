'use strict';

const net = require('node:net');
const { normalizeProxyConfig } = require('./socks5-http-bridge');

function formattedProxyHost(host) {
  return net.isIP(host) === 6 ? '[' + host + ']' : host;
}

function proxyAuthorization(config) {
  if (!config.username || !config.password) return '';
  return 'Proxy-Authorization: Basic ' +
    Buffer.from(config.username + ':' + config.password, 'utf8').toString('base64') + '\r\n';
}

// 用 CONNECT 进行真实握手测试；无认证代理不发送 Proxy-Authorization。
function testHttpProxy(input) {
  const config = normalizeProxyConfig(input);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: config.host, port: config.port });
    let responseBuffer = Buffer.alloc(0);
    let settled = false;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      socket.setTimeout(0);
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    };

    socket.setTimeout(10000, () => finish(new Error('HTTP 代理连接超时。')));
    socket.once('connect', () => {
      const lines = [
        'CONNECT example.com:443 HTTP/1.1',
        'Host: example.com:443',
        'Proxy-Connection: Keep-Alive',
      ];
      const authHeader = proxyAuthorization(config).trim();
      if (authHeader) lines.push(authHeader);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
    });

    socket.on('data', (chunk) => {
      responseBuffer = Buffer.concat([responseBuffer, chunk]);
      if (responseBuffer.length > 16384) {
        finish(new Error('HTTP 代理返回的响应头过大。'));
        return;
      }
      const end = responseBuffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const header = responseBuffer.subarray(0, end).toString('latin1');
      const firstLine = header.split('\r\n', 1)[0];
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s|$)/i.exec(firstLine);
      if (!match) {
        finish(new Error('HTTP 代理返回了无效响应。'));
        return;
      }
      const statusCode = Number(match[1]);
      if (statusCode === 407) {
        finish(new Error('HTTP 代理要求认证或用户名/密码不正确。'));
      } else if (statusCode >= 200 && statusCode < 300) {
        finish(null, { success: true, message: 'HTTP 代理 CONNECT 握手成功。' });
      } else {
        finish(new Error('HTTP 代理拒绝 CONNECT 请求，状态码：' + statusCode));
      }
    });

    socket.on('error', (error) => {
      finish(new Error('HTTP 代理连接失败：' + String(error && error.message ? error.message : '未知错误')));
    });
  });
}

module.exports = { formattedProxyHost, proxyAuthorization, testHttpProxy };
