import { execFile } from 'node:child_process';
import { createWriteStream, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from '@jest/globals';

const execFileAsync = promisify(execFile);

// Obvious placeholder. Not a credential.
const API_KEY_PLACEHOLDER = 'placeholder-api-key';

// Group ids from OpenSSL's tls group table: pure ML-KEM and the hybrid
// ML-KEM groups. A share of at least 1184 bytes is an ML-KEM-768 (or larger)
// encapsulation key, which is bigger than every classical group in that table.
const POST_QUANTUM_GROUPS = new Set([
  0x0200, 0x0201, 0x0202, 0x11eb, 0x11ec, 0x11ed,
]);
const MLKEM768_PUBLIC_KEY_BYTES = 1184;

const SCRAPING_OPERATIONS = [
  '/ai/question',
  '/ai/fields',
  '/html',
  '/text',
  '/selected',
  '/selected-multiple',
  '/account',
];

function hasPostQuantumKeyShare(shares) {
  return shares.some(
    (share) =>
      POST_QUANTUM_GROUPS.has(share.groupId) ||
      share.length >= MLKEM768_PUBLIC_KEY_BYTES
  );
}

function clientHelloBody(buffer) {
  if (buffer.length < 5 || buffer[0] !== 22) {
    return null;
  }
  const recordLength = buffer.readUInt16BE(3);
  if (buffer.length < 5 + recordLength) {
    return null;
  }
  const handshake = buffer.subarray(5, 5 + recordLength);
  if (handshake[0] !== 1 || handshake.length < 4) {
    return null;
  }
  const messageLength =
    (handshake[1] << 16) | (handshake[2] << 8) | handshake[3];
  if (handshake.length < 4 + messageLength) {
    return null;
  }
  return handshake.subarray(4, 4 + messageLength);
}

function keySharesFromClientHello(body) {
  let offset = 0;
  offset += 2 + 32;
  offset += 1 + body[offset];
  const cipherSuitesLength = body.readUInt16BE(offset);
  offset += 2 + cipherSuitesLength;
  offset += 1 + body[offset];
  const extensionsLength = body.readUInt16BE(offset);
  offset += 2;
  const extensionsEnd = offset + extensionsLength;
  const shares = [];

  while (offset + 4 <= extensionsEnd) {
    const extensionType = body.readUInt16BE(offset);
    offset += 2;
    const extensionLength = body.readUInt16BE(offset);
    offset += 2;
    const extension = body.subarray(offset, offset + extensionLength);
    offset += extensionLength;
    if (extensionType !== 51) {
      continue;
    }
    const listLength = extension.readUInt16BE(0);
    let cursor = 2;
    while (cursor + 4 <= 2 + listLength) {
      const groupId = extension.readUInt16BE(cursor);
      cursor += 2;
      const length = extension.readUInt16BE(cursor);
      cursor += 2;
      shares.push({ groupId, length });
      cursor += length;
    }
  }

  return shares;
}

function dockerfileBaseImage() {
  const dockerfile = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    '../Dockerfile'
  );
  const source = readFileSync(dockerfile, 'utf8');
  const fromLine = source
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('FROM ') && !line.startsWith('FROM --'));
  if (!fromLine) {
    throw new Error('Dockerfile has no runtime base image');
  }
  return fromLine.slice('FROM '.length).split(/\s+/)[0];
}

async function nodeVersionOfImage(imageRef) {
  let name = imageRef;
  if (name.startsWith('docker.io/')) {
    name = name.slice('docker.io/'.length);
  }
  const colon = name.lastIndexOf(':');
  const image = colon === -1 ? name : name.slice(0, colon);
  const tag = colon === -1 ? 'latest' : name.slice(colon + 1);
  const repo = image.includes('/') ? image : `library/${image}`;
  const tokenResponse = await fetch(
    `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`
  );
  if (!tokenResponse.ok) {
    throw new Error(`registry token request failed (${tokenResponse.status})`);
  }
  const { token } = await tokenResponse.json();
  const accept =
    'application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json';
  const listResponse = await fetch(
    `https://registry-1.docker.io/v2/${repo}/manifests/${tag}`,
    { headers: { Authorization: `Bearer ${token}`, Accept: accept } }
  );
  if (!listResponse.ok) {
    throw new Error(`image manifest request failed (${listResponse.status})`);
  }
  let manifest = await listResponse.json();
  if (Array.isArray(manifest.manifests)) {
    const arch = process.arch === 'x64' ? 'amd64' : process.arch;
    const match = manifest.manifests.find(
      (entry) =>
        entry.platform?.os === 'linux' && entry.platform?.architecture === arch
    );
    if (!match) {
      throw new Error(`no linux/${arch} image for ${imageRef}`);
    }
    const manifestResponse = await fetch(
      `https://registry-1.docker.io/v2/${repo}/manifests/${match.digest}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.docker.distribution.manifest.v2+json',
        },
      }
    );
    if (!manifestResponse.ok) {
      throw new Error(
        `platform manifest request failed (${manifestResponse.status})`
      );
    }
    manifest = await manifestResponse.json();
  }
  const configResponse = await fetch(
    `https://registry-1.docker.io/v2/${repo}/blobs/${manifest.config.digest}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!configResponse.ok) {
    throw new Error(`image config request failed (${configResponse.status})`);
  }
  const config = await configResponse.json();
  const versionLine = (config.config?.Env || []).find((entry) =>
    entry.startsWith('NODE_VERSION=')
  );
  if (!versionLine) {
    throw new Error(`${imageRef} config has no NODE_VERSION`);
  }
  return versionLine.slice('NODE_VERSION='.length);
}

async function officialNodeBinary(version) {
  const platform = `linux-${process.arch === 'x64' ? 'x64' : process.arch}`;
  const directory = path.join(
    os.tmpdir(),
    'webscraping-ai-node-runtime',
    version
  );
  const binary = path.join(
    directory,
    `node-v${version}-${platform}`,
    'bin',
    'node'
  );
  try {
    await fs.access(binary);
    return binary;
  } catch {
    // Download the official build for the image's NODE_VERSION.
  }
  await fs.mkdir(directory, { recursive: true });
  const tarball = path.join(directory, 'node.tar.xz');
  const url = `https://nodejs.org/dist/v${version}/node-v${version}-${platform}.tar.xz`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`node ${version} download failed (${response.status})`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(tarball));
  await execFileAsync('tar', ['-xJf', tarball, '-C', directory]);
  await fs.access(binary);
  return binary;
}

function writeHarness(directory) {
  const hookPath = path.join(directory, 'hook.mjs');
  const driverPath = path.join(directory, 'driver.mjs');
  const hook = `
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!url.endsWith('/src/index.js')) {
    return result;
  }
  let source = Buffer.from(result.source).toString('utf8');
  if (!source.includes('class WebScrapingAIClient')) {
    throw new Error('scraping client class was not loaded');
  }
  source = source.replace('server.connect(transport)', 'Promise.resolve()');
  source += '\\nexport { WebScrapingAIClient };\\n';
  return { ...result, source, format: 'module', shortCircuit: true };
}
`;
  const driver = `
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(process.env.HOOK_URL, pathToFileURL(process.cwd() + '/'));
const { WebScrapingAIClient } = await import(pathToFileURL(process.env.APP_ENTRY).href);
const client = new WebScrapingAIClient({
  apiKey: process.env.API_KEY_PLACEHOLDER,
  baseUrl: process.env.BASE_URL,
  timeout: 10000,
});
await client.question('https://example.com/a', 'topic', {});
await client.fields('https://example.com/b', { title: 'the title' }, {});
await client.html('https://example.com/c', {});
await client.text('https://example.com/d', {});
await client.selected('https://example.com/e', '.main', {});
await client.selectedMultiple('https://example.com/f', ['.a', '.b'], {});
await client.account();
process.exit(0);
`;
  return Promise.all([
    fs.writeFile(hookPath, hook),
    fs.writeFile(driverPath, driver),
  ]).then(() => ({ hookPath, driverPath }));
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

async function captureScrapingHandshakes(nodeBinary) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pq-tls-'));
  const certPath = path.join(directory, 'cert.pem');
  const keyPath = path.join(directory, 'key.pem');
  await execFileAsync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '1',
    '-nodes',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
  ]);
  const { hookPath, driverPath } = await writeHarness(directory);
  const secureContext = tls.createSecureContext({
    cert: await fs.readFile(certPath),
    key: await fs.readFile(keyPath),
  });
  const captures = [];

  const server = net.createServer((socket) => {
    const chunks = [];
    const takeHello = (chunk) => {
      chunks.push(chunk);
      const buffered = Buffer.concat(chunks);
      const body = clientHelloBody(buffered);
      if (!body) {
        return;
      }
      socket.off('data', takeHello);
      const shares = keySharesFromClientHello(body);
      socket.pause();
      socket.unshift(buffered);
      const tlsSocket = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext,
      });
      const httpChunks = [];
      tlsSocket.on('data', (data) => {
        httpChunks.push(data);
        const text = Buffer.concat(httpChunks).toString('utf8');
        const endOfHeaders = text.indexOf('\r\n\r\n');
        if (endOfHeaders === -1) {
          return;
        }
        const head = text.slice(0, endOfHeaders);
        const requestLine = head.split('\r\n')[0];
        const target = requestLine.split(' ')[1] || '';
        captures.push({
          path: target.split('?')[0],
          head,
          shares,
        });
        tlsSocket.end(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}'
        );
      });
      tlsSocket.on('error', () => {});
    };
    socket.on('data', takeHello);
    socket.on('error', () => {});
  });

  const port = await listen(server);
  const child = execFile(
    nodeBinary,
    [driverPath],
    {
      cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        HOOK_URL: pathToFileURL(hookPath).href,
        APP_ENTRY: path.resolve(
          path.dirname(new URL(import.meta.url).pathname),
          'index.js'
        ),
        API_KEY_PLACEHOLDER,
        WEBSCRAPING_AI_API_KEY: API_KEY_PLACEHOLDER,
        BASE_URL: `https://127.0.0.1:${port}`,
        NODE_EXTRA_CA_CERTS: certPath,
      },
    },
    () => {}
  );
  const stderrChunks = [];
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
  const exitCode = await new Promise((resolve) => child.on('exit', resolve));
  await new Promise((resolve) => server.close(resolve));
  if (exitCode !== 0) {
    throw new Error(
      `scraping client exited ${exitCode}: ${Buffer.concat(stderrChunks).toString('utf8')}`
    );
  }
  return captures;
}

describe('scraping client TLS key exchange', () => {
  test('protects every scraping request API key with a post-quantum TLS key share', async () => {
    const image = dockerfileBaseImage();
    const version = await nodeVersionOfImage(image);
    const nodeBinary = await officialNodeBinary(version);
    const captures = await captureScrapingHandshakes(nodeBinary);

    expect(captures.map((capture) => capture.path)).toEqual(
      SCRAPING_OPERATIONS
    );
      for (const capture of captures) {
        const keyShareGroups = capture.shares.map((share) => share.groupId);
        expect({
          path: capture.path,
          apiKeyInsideHandshake: capture.head.includes(API_KEY_PLACEHOLDER),
          keyShareGroups,
          postQuantumKeyShare: hasPostQuantumKeyShare(capture.shares),
        }).toEqual({
          path: capture.path,
          apiKeyInsideHandshake: true,
          keyShareGroups,
          postQuantumKeyShare: true,
        });
      }
  }, 180000);
});
