import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { redactSecrets } from '../../src/team/redact.js';

const savedEnv = { ...process.env };
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agenthub-redact-home-'));
  process.env.AGENTHUB_HOME = home;
});

afterEach(() => {
  process.env = { ...savedEnv };
  rmSync(home, { recursive: true, force: true });
});

describe('redactSecrets', () => {
  it('redacts common token formats', () => {
    const text = [
      'sk-1234567890abcdef',
      'ghp_12345678901234567890',
      'github_pat_12345678901234567890',
      'AIza12345678901234567890123456789012',
      'Bearer abcdefghijklmnop',
      'xoxb-1234567890',
    ].join(' ');

    expect(redactSecrets(text)).toBe(Array(6).fill('[REDACTED]').join(' '));
  });

  it('redacts configured and extra values while preserving ordinary text', () => {
    writeFileSync(join(home, 'secrets.env'), 'API_TOKEN="configured-value-123"\n');

    expect(redactSecrets('keep this configured-value-123 and supplied-value', ['supplied-value']))
      .toBe('keep this [REDACTED] and [REDACTED]');
    expect(redactSecrets('plain words and punctuation stay unchanged.'))
      .toBe('plain words and punctuation stay unchanged.');
  });
});
