import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { secretsFile } from '../paths.js';
import type { AgentDef } from './registry.js';

/** Parses KEY=VALUE lines from secrets.env into a key-value map. */
export function loadSecrets(): Record<string, string> {
  const file = secretsFile();
  if (!existsSync(file)) return {};

  const text = readFileSync(file, 'utf8');
  const secrets: Record<string, string> = {};

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;

    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    if (key) secrets[key] = val;
  }

  return secrets;
}

/** Saves or updates an env var secret in secrets.env with mode 0600. */
export function saveSecret(env: string, value: string): void {
  const key = env.trim();
  if (!key || /[=\r\n\s]/.test(key)) {
    throw new Error(`Invalid environment variable name: "${env}"`);
  }
  const cleanValue = value.replace(/[\r\n]/g, '');

  const file = secretsFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });

  const secrets = loadSecrets();
  secrets[key] = cleanValue;
  const content =
    Object.entries(secrets)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n';

  writeFileSync(file, content, { mode: 0o600 });
  // Ensure 0600 even when overwriting an existing file or under restrictive/permissive umask.
  chmodSync(file, 0o600);
}

/** Resolves an agent's API key from process.env first, falling back to secrets.env. */
export function resolveKey(def: AgentDef): string | undefined {
  if (!def.apiKeyEnv) return undefined;
  const fromEnv = process.env[def.apiKeyEnv];
  if (fromEnv) return fromEnv;
  const fromFile = loadSecrets()[def.apiKeyEnv];
  return fromFile || undefined;
}
