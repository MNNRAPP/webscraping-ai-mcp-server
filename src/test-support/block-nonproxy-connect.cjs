'use strict';

const fs = require('fs');
const net = require('net');

// Test-only fence. The product under test still uses its real HTTP client.
// Connections to the local observer proxy are allowed. Every other TCP
// connect is refused before a packet is sent, and recorded so a fix that
// ignores the proxy still has to show it attempted the vendor call.
const proxy = new URL(process.env.TEST_PROXY_URL);
const proxyPort = Number(proxy.port);
const proxyHosts = new Set([proxy.hostname]);
const logPath = process.env.TEST_CONNECT_LOG;

function connectionArgs(args) {
  // net.connect() calls socket.connect() with an already-normalized
  // [options, callback] array. See Node lib/net.js Socket.prototype.connect.
  if (Array.isArray(args[0]) && args[0][0] && typeof args[0][0] === 'object') {
    return args[0];
  }
  return args;
}

function describeDestination(args) {
  const list = connectionArgs(args);
  const first = list[0];
  if (first && typeof first === 'object') {
    return {
      host: String(first.host || first.hostname || ''),
      port: Number(first.port || 0),
    };
  }
  if (typeof first === 'number') {
    return {
      host: typeof list[1] === 'string' ? list[1] : '',
      port: first,
    };
  }
  return { host: '', port: 0 };
}

function record(entry) {
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\n');
}

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  const destination = describeDestination(args);
  const allowed =
    destination.port === proxyPort && proxyHosts.has(destination.host);
  record({
    allowed,
    host: destination.host,
    port: destination.port,
  });
  if (allowed) {
    return originalConnect.apply(this, args);
  }

  const error = new Error('Refused connection outside the test proxy');
  error.code = 'ECONNREFUSED';
  process.nextTick(() => {
    this.destroy(error);
  });
  return this;
};
