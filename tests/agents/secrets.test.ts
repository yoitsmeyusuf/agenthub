import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadSecrets, resolveKey, saveSecret } from '../../src/agents/secrets.js';
import type { AgentDef } from '../../src/agents/registry.js';
import { secretsFile } from '../../src/paths.js';

const savedEnv = { ...process.env };
let tempHome: string;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'agenthub-sec-home-'));
  process.env.AGENTHUB_HOME = tempHome;
  delete process.env.TEST_AGENT_KEY;
});

afterEach(() => {
  process.env = { ...savedEnv };
  rmSync(tempHome, { recursive: true, force: true });
});

describe('secrets', () => {
  it('returns empty object when secrets.env does not exist', () => {
    expect(loadSecrets()).toEqual({});
  });

  it('saveSecret writes file with mode 0o600 and preserves other keys', () => {
    saveSecret('KEY_ONE', 'secret-1');
    const mode = statSync(secretsFile()).mode & 0o777;
    expect(mode).toBe(0o600);

    saveSecret('KEY_TWO', 'secret=2==');
    expect(loadSecrets()).toEqual({
      KEY_ONE: 'secret-1',
      KEY_TWO: 'secret=2==',
    });

    saveSecret('KEY_ONE', 'updated-1');
    expect(loadSecrets()).toEqual({
      KEY_ONE: 'updated-1',
      KEY_TWO: 'secret=2==',
    });
    expect(statSync(secretsFile()).mode & 0o777).toBe(0o600);
  });

  it('loadSecrets ignores comments/blank lines and strips matching quotes', () => {
    const file = secretsFile();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '# comment\n\nPLAIN=abc\nQUOTED="hello world"\nSINGLE=\'xyz\'\n', {
      mode: 0o600,
    });
    expect(loadSecrets()).toEqual({
      PLAIN: 'abc',
      QUOTED: 'hello world',
      SINGLE: 'xyz',
    });
  });

  it('resolveKey prefers process.env over secrets file', () => {
    const def: AgentDef = {
      name: 'test-api',
      type: 'anthropic',
      description: 'Test agent',
      apiKeyEnv: 'TEST_AGENT_KEY',
      notes: [],
      limits: {},
    };

    expect(resolveKey(def)).toBeUndefined();

    saveSecret('TEST_AGENT_KEY', 'from-secrets-file');
    expect(resolveKey(def)).toBe('from-secrets-file');

    process.env.TEST_AGENT_KEY = 'from-process-env';
    expect(resolveKey(def)).toBe('from-process-env');

    expect(resolveKey({ ...def, apiKeyEnv: undefined })).toBeUndefined();
  });
});
