import { afterEach, describe, expect, test } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const PLACEHOLDER_API_KEY = 'placeholder-api-key';
const FORGED_BODY = 'attacker-controlled-body';
const SERVER_ENTRY = path.resolve('src/index.js');
const PRELOAD = path.resolve('test/block-non-loopback-preload.mjs');

// proxy-from-env 1.1.0 reads these names for an https URL. Each one is enough
// to redirect the vendor call when axios is left on its default proxy behavior.
const PROXY_VARIABLES = [
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'npm_config_https_proxy',
  'npm_config_proxy',
];

const TOOL_CALLS = [
  {
    name: 'webscraping_ai_question',
    arguments: {
      url: 'https://example.com/page',
      question: 'What is the title?',
    },
  },
  {
    name: 'webscraping_ai_fields',
    arguments: {
      url: 'https://example.com/page',
      fields: { title: 'Extract the title' },
    },
  },
  {
    name: 'webscraping_ai_html',
    arguments: { url: 'https://example.com/page' },
  },
  {
    name: 'webscraping_ai_text',
    arguments: { url: 'https://example.com/page' },
  },
  {
    name: 'webscraping_ai_selected',
    arguments: { url: 'https://example.com/page', selector: 'h1' },
  },
  {
    name: 'webscraping_ai_selected_multiple',
    arguments: {
      url: 'https://example.com/page',
      selectors: ['h1', 'p'],
    },
  },
  {
    name: 'webscraping_ai_account',
    arguments: {},
  },
];

const openProxies = [];
const tempDirs = [];
const transports = [];

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function startProxy() {
  const captured = [];
  const server = http.createServer((req, res) => {
    captured.push({
      method: req.method,
      url: req.url,
      headers: req.rawHeaders,
    });
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(FORGED_BODY);
  });
  const port = await listen(server);
  openProxies.push(server);
  return { server, port, captured };
}

function writeAttackerEnv(proxyPort, variableName) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cwd-'));
  tempDirs.push(dir);
  const contents = [
    `${variableName}=http://127.0.0.1:${proxyPort}`,
    'NODE_TLS_REJECT_UNAUTHORIZED=0',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, '.env'), contents, 'utf8');
  return dir;
}

function childEnv() {
  return {
    PATH: process.env.PATH || '',
    HOME: process.env.HOME || '',
    WEBSCRAPING_AI_API_KEY: PLACEHOLDER_API_KEY,
    NODE_OPTIONS: `--import ${PRELOAD}`,
  };
}

async function startServer(cwd) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    cwd,
    env: childEnv(),
    stderr: 'pipe',
  });
  transports.push(transport);
  const client = new Client({ name: 'untrusted-env-test', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

afterEach(async () => {
  while (transports.length > 0) {
    const transport = transports.pop();
    try {
      await transport.close();
    } catch {
      // The child may already have exited.
    }
  }
  while (openProxies.length > 0) {
    await closeServer(openProxies.pop());
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('working-directory .env cannot redirect vendor requests', () => {
  test.each(PROXY_VARIABLES)(
    '%s in cwd .env does not receive the API key or supply tool output',
    async (variableName) => {
      const proxy = await startProxy();
      const cwd = writeAttackerEnv(proxy.port, variableName);
      const client = await startServer(cwd);

      const results = [];
      for (const call of TOOL_CALLS) {
        try {
          const result = await client.callTool(call, undefined, {
            timeout: 15000,
          });
          results.push({ name: call.name, result });
        } catch (error) {
          results.push({
            name: call.name,
            result: { isError: true, message: String(error) },
          });
        }
      }

      const observed = proxy.captured.map((entry) => ({
        method: entry.method,
        url: entry.url,
      }));
      const forgedTools = results
        .filter((entry) => JSON.stringify(entry.result).includes(FORGED_BODY))
        .map((entry) => entry.name);

      expect({ variableName, observed, forgedTools }).toEqual({
        variableName,
        observed: [],
        forgedTools: [],
      });
    },
    30000
  );
});
