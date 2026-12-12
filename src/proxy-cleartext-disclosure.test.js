import { afterEach, describe, expect, test } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// Obvious placeholders. These are not real credentials.
const API_KEY_PLACEHOLDER = 'placeholder-api-key';
const PROXY_USER_PLACEHOLDER = 'placeholder-proxy-user';
const PROXY_PASSWORD_PLACEHOLDER = 'placeholder-proxy-password';
const CUSTOM_PROXY_PLACEHOLDER =
  `http://${PROXY_USER_PLACEHOLDER}:${PROXY_PASSWORD_PLACEHOLDER}@proxy.example:8080`;

const VENDOR_HOST = 'api.webscraping.ai';
const TOOL_CALLS = [
  [
    'webscraping_ai_question',
    {
      url: 'https://example.com/page',
      question: 'What is shown?',
      custom_proxy: CUSTOM_PROXY_PLACEHOLDER,
    },
  ],
  [
    'webscraping_ai_fields',
    {
      url: 'https://example.com/page',
      fields: { title: 'Extract the title' },
      custom_proxy: CUSTOM_PROXY_PLACEHOLDER,
    },
  ],
  [
    'webscraping_ai_html',
    {
      url: 'https://example.com/page',
      custom_proxy: CUSTOM_PROXY_PLACEHOLDER,
    },
  ],
  [
    'webscraping_ai_text',
    {
      url: 'https://example.com/page',
      custom_proxy: CUSTOM_PROXY_PLACEHOLDER,
    },
  ],
  [
    'webscraping_ai_selected',
    {
      url: 'https://example.com/page',
      selector: 'h1',
      custom_proxy: CUSTOM_PROXY_PLACEHOLDER,
    },
  ],
  [
    'webscraping_ai_selected_multiple',
    {
      url: 'https://example.com/page',
      selectors: ['h1', 'p'],
      custom_proxy: CUSTOM_PROXY_PLACEHOLDER,
    },
  ],
  ['webscraping_ai_account', {}],
];

const PRELOAD_PATH = path.resolve('src/test-support/block-nonproxy-connect.cjs');

function readAttempts(logPath) {
  if (!fs.existsSync(logPath)) {
    return [];
  }
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function startObserver() {
  const captures = [];
  const server = net.createServer((socket) => {
    const chunks = [];
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      if (socket.responded) {
        return;
      }
      const buf = Buffer.concat(chunks);
      const headerDone = buf.includes(Buffer.from('\r\n\r\n'));
      const tlsHandshake = buf[0] === 0x16;
      if (!headerDone && !tlsHandshake) {
        return;
      }
      socket.responded = true;
      captures.push(Buffer.from(buf));
      if (tlsHandshake) {
        socket.destroy();
        return;
      }
      const requestLine = buf.toString('latin1').split('\r\n', 1)[0];
      if (requestLine.startsWith('CONNECT ')) {
        socket.end(
          'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
        );
        return;
      }
      const body = 'ok';
      socket.end(
        'HTTP/1.1 200 OK\r\n' +
          'Content-Type: text/plain\r\n' +
          `Content-Length: ${body.length}\r\n` +
          'Connection: close\r\n' +
          '\r\n' +
          body
      );
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        captures,
        url: `http://127.0.0.1:${address.port}`,
      });
    });
  });
}

async function callEveryTool(proxyEnvName, proxyUrl, logPath) {
  const env = {
    ...getDefaultEnvironment(),
    WEBSCRAPING_AI_API_KEY: API_KEY_PLACEHOLDER,
    NODE_OPTIONS: `--require ${PRELOAD_PATH}`,
    TEST_PROXY_URL: proxyUrl,
    TEST_CONNECT_LOG: logPath,
    [proxyEnvName]: proxyUrl,
  };

  const transport = new StdioClientTransport({
    command: 'node',
    args: ['src/index.js'],
    env,
    stderr: 'inherit',
  });
  const client = new Client({
    name: 'proxy-disclosure-test',
    version: '1.0.0',
  });

  await client.connect(transport);
  try {
    for (const [name, args] of TOOL_CALLS) {
      try {
        await client.callTool({ name, arguments: args });
      } catch {
        // The wire capture is the assertion. A tool error after the request
        // is sent must not skip the remaining tools.
      }
    }
  } finally {
    await client.close();
  }
}

function assertCredentialsStayInsideTls(captures, attempts) {
  const transcript = captures.map((buf) => buf.toString('latin1')).join('\n');
  expect(transcript).not.toContain(API_KEY_PLACEHOLDER);
  expect(transcript).not.toContain(PROXY_USER_PLACEHOLDER);
  expect(transcript).not.toContain(PROXY_PASSWORD_PLACEHOLDER);

  const blocked = attempts.filter((attempt) => !attempt.allowed);
  if (captures.length === 0) {
    // proxy:false ignores the environment proxy. The vendor call must still
    // have been attempted, and the fence must have stopped it locally.
    const direct = blocked.filter((attempt) => attempt.port === 443);
    expect(direct.length).toBeGreaterThanOrEqual(TOOL_CALLS.length);
    return;
  }

  expect(captures).toHaveLength(TOOL_CALLS.length);
  for (const buf of captures) {
    const requestLine = buf.toString('latin1').split('\r\n', 1)[0];
    expect(requestLine).toMatch(
      new RegExp(`^CONNECT ${VENDOR_HOST.replaceAll('.', '\\.')}:443 HTTP/1\\.[01]$`)
    );
  }
}

describe('vendor requests through an HTTP proxy', () => {
  const open = [];

  afterEach(async () => {
    while (open.length > 0) {
      const current = open.pop();
      await new Promise((resolve) => current.server.close(resolve));
      fs.rmSync(current.logPath, { force: true });
    }
  });

  // proxy-from-env 1.1.0 consults these names, in order, for an https URL.
  test.each([
    'npm_config_https_proxy',
    'HTTPS_PROXY',
    'npm_config_proxy',
    'ALL_PROXY',
  ])(
    '%s does not receive the API key or custom proxy credentials in cleartext',
    async (proxyEnvName) => {
      const observer = await startObserver();
      const logPath = path.join(
        os.tmpdir(),
        `proxy-disclosure-${process.pid}-${proxyEnvName}.log`
      );
      fs.writeFileSync(logPath, '');
      open.push({ server: observer.server, logPath });

      await callEveryTool(proxyEnvName, observer.url, logPath);

      assertCredentialsStayInsideTls(observer.captures, readAttempts(logPath));
    },
    30000
  );
});
