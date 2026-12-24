import { loadSecrets } from '../agents/secrets.js';

const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AIza[0-9A-Za-z_-]{30,}/g,
  /Bearer\s+[A-Za-z0-9._-]{16,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
];

function secretsFromFile(): string[] {
  try {
    return Object.values(loadSecrets());
  } catch {
    return [];
  }
}

/** Replace configured credential values and common token formats before sharing text. */
export function redactSecrets(text: string, extra: string[] = []): string {
  const configured = secretsFromFile();
  const values = [...new Set([...configured, ...extra].filter((value) => typeof value === 'string' && value.length > 0))]
    .sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const value of values) {
    redacted = redacted.split(value).join('[REDACTED]');
  }
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, '[REDACTED]');
  }
  return redacted;
}
