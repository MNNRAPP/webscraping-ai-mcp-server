import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@jest/globals';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Local environment files git keeps out of the repository. `.env` is also what
// the server loads at process start. `.env.example` is a committed template
// and is intentionally not in this list. `.env.vault` is not gitignored, but
// dotenv reads it from the working directory when DOTENV_KEY is set, and the
// same build copy includes it.
const GITIGNORED_ENV_FILES = [
  '.env',
  '.env.local',
  '.env.development.local',
  '.env.test.local',
  '.env.production.local',
];
const SECRET_ENV_FILES = [...GITIGNORED_ENV_FILES, '.env.vault'];

// Present in the server source that the image is supposed to contain.
const APPLICATION_MARKER = 'https://api.webscraping.ai';

function readPrefix(filePath, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function isGzip(prefix) {
  return prefix.length >= 2 && prefix[0] === 0x1f && prefix[1] === 0x8b;
}

function isTar(prefix) {
  return prefix.length >= 262 && prefix.subarray(257, 262).toString('ascii') === 'ustar';
}

function bufferContains(filePath, needle) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const overlap = Math.max(0, needle.length - 1);
    let carry = Buffer.alloc(0);
    const chunk = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) return false;
      const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      if (data.includes(needle)) return true;
      carry = Buffer.from(data.subarray(Math.max(0, data.length - overlap)));
    }
  } finally {
    fs.closeSync(fd);
  }
}

// Expand docker save archives, gzip blobs, and layer tarballs so a secret that
// exists only inside a historical layer is still visible.
function collectLeaves(filePath, depth, leaves) {
  if (depth > 8) {
    leaves.push(filePath);
    return;
  }
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(filePath)) {
      collectLeaves(path.join(filePath, name), depth, leaves);
    }
    return;
  }
  if (!stat.isFile() || stat.size === 0) return;

  const prefix = readPrefix(filePath, 512);
  if (isGzip(prefix)) {
    const out = `${filePath}.gunzip`;
    const fd = fs.openSync(out, 'w');
    try {
      execFileSync('gzip', ['-dc', '--', filePath], { stdio: ['ignore', fd, 'pipe'] });
    } catch {
      fs.closeSync(fd);
      leaves.push(filePath);
      return;
    }
    fs.closeSync(fd);
    collectLeaves(out, depth + 1, leaves);
    return;
  }
  if (isTar(prefix)) {
    const dir = `${filePath}.extracted`;
    fs.mkdirSync(dir, { recursive: true });
    try {
      execFileSync('tar', ['-xf', filePath, '-C', dir]);
    } catch {
      leaves.push(filePath);
      return;
    }
    collectLeaves(dir, depth + 1, leaves);
    return;
  }
  leaves.push(filePath);
}

function leavesUnder(rootDir) {
  const leaves = [];
  collectLeaves(rootDir, 0, leaves);
  return leaves;
}

function docker(args, options = {}) {
  return execFileSync('docker', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: options.stdio ?? 'pipe',
    timeout: options.timeout ?? 120000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

test(
  'image built from the repository Dockerfile does not disclose API keys from local environment files',
  () => {
    const tag = `wsa-mcp-env-secret-test:${crypto.randomBytes(8).toString('hex')}`;
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wsa-image-secret-'));
    const archive = path.join(scratch, 'image.tar');
    const planted = new Map();
    const previous = new Map();

    try {
      for (const rel of SECRET_ENV_FILES) {
        const abs = path.join(ROOT, rel);
        if (fs.existsSync(abs)) {
          previous.set(abs, fs.readFileSync(abs));
        }
        const sentinel = `placeholder-not-a-real-api-key-${crypto.randomBytes(16).toString('hex')}`;
        planted.set(rel, Buffer.from(sentinel));
        fs.writeFileSync(abs, `WEBSCRAPING_AI_API_KEY=${sentinel}\n`, { mode: 0o600 });
      }
      for (const rel of GITIGNORED_ENV_FILES) {
        const ignored = execFileSync('git', ['check-ignore', '--', rel], {
          cwd: ROOT,
          encoding: 'utf8',
        }).trim();
        expect(ignored).toBe(rel);
      }

      docker(['build', '-f', path.join(ROOT, 'Dockerfile'), '-t', tag, ROOT], {
        stdio: 'inherit',
        timeout: 540000,
      });
      docker(['save', '-o', archive, tag], { timeout: 180000 });

      const marker = Buffer.from(APPLICATION_MARKER);
      const leaves = leavesUnder(archive);
      let markerFound = false;
      const leaked = [];
      for (const filePath of leaves) {
        if (!markerFound && bufferContains(filePath, marker)) markerFound = true;
        for (const [rel, sentinel] of planted) {
          if (leaked.includes(rel)) continue;
          if (bufferContains(filePath, sentinel)) leaked.push(rel);
        }
      }
      expect(markerFound).toBe(true);
      expect(leaked).toEqual([]);
    } finally {
      for (const rel of SECRET_ENV_FILES) {
        const abs = path.join(ROOT, rel);
        if (previous.has(abs)) {
          fs.writeFileSync(abs, previous.get(abs));
        } else if (fs.existsSync(abs)) {
          fs.rmSync(abs, { force: true });
        }
      }
      fs.rmSync(scratch, { recursive: true, force: true });
      try {
        docker(['image', 'rm', '-f', tag], { stdio: 'ignore' });
      } catch {
        // The image may not exist if the build failed.
      }
    }
  },
  600000
);
