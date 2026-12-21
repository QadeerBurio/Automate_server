import { afterAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A throwaway key generated for this test only.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devos-gh-'));
const keyFile = path.join(dir, 'app.pem');
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
fs.writeFileSync(keyFile, pem);

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.GITHUB_APP_ID = '123456';
process.env.GITHUB_APP_PRIVATE_KEY_PATH = keyFile;
delete process.env.GITHUB_APP_PRIVATE_KEY;
delete process.env.GITHUB_TOKEN;

const gh = await import('./services/github/github.js');

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('GitHub App key from a file', () => {
  it('reads the key from GITHUB_APP_PRIVATE_KEY_PATH and counts the App as configured', () => {
    expect(gh.appPrivateKey()).toBe(pem);
    expect(gh.githubConfigured()).toBe(true);
  });

  it('reports an unreadable key file by path and code, never with key material', () => {
    fs.rmSync(keyFile);
    let message = '';
    try {
      gh.appPrivateKey();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('GitHub App key file unreadable');
    expect(message).toContain('ENOENT');
    expect(message).not.toContain('PRIVATE KEY');
  });

  it('parses repository URLs and rejects others', () => {
    expect(gh.parseRepoUrl('https://github.com/QadeerBurio/devos-integration-test.git')).toEqual({ owner: 'QadeerBurio', repo: 'devos-integration-test' });
    expect(() => gh.parseRepoUrl('https://example.com/a/b')).toThrow();
  });
});
