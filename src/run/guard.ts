import { readFileSync } from 'node:fs';

interface Ancestor {
  pid: number;
  cmdline: string;
}

function readLinuxAncestors(): Ancestor[] {
  if (process.platform !== 'linux') return [];

  const ancestors: Ancestor[] = [];
  let pid = process.ppid;
  for (let depth = 0; depth < 64 && pid > 0; depth += 1) {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch {
      break;
    }

    // The comm field is parenthesized and may itself contain spaces or ')'.
    const closeParen = stat.lastIndexOf(')');
    if (closeParen < 0) break;
    const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
    const parentPid = Number(fields[1]);
    if (!Number.isInteger(parentPid)) break;

    let cmdline = '';
    try {
      cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    } catch {
      // Keep walking even when a process exits between reading stat and cmdline.
    }
    ancestors.push({ pid, cmdline });
    pid = parentPid;
  }
  return ancestors;
}

function commandIdentity(cmdline: string): string | undefined {
  const args = cmdline.includes('\0')
    ? cmdline.split('\0').filter(Boolean)
    : cmdline.trim().split(/\s+/).filter(Boolean);
  if (!args.length) return undefined;

  const base = (arg: string) => arg.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '');
  const executable = base(args[0]!);
  if (executable === 'agenthub') return undefined;

  let identity = executable;
  if (executable === 'node' || executable === 'bun') {
    const script = args[1] ? base(args[1]) : '';
    // The agenthub CLI can also be started as `node .../agenthub`.
    if (!script || script === 'agenthub') return undefined;
    identity = script;
  }

  if (identity === 'claude' || identity.startsWith('claude-')) return 'claude';
  if (identity === 'opencode' || identity.startsWith('opencode-')) return 'opencode';
  if (identity === 'agy' || identity.startsWith('agy-')) return 'agy';
  return undefined;
}

export function insideAgent(opts?: { env?: NodeJS.ProcessEnv; ancestors?: () => string[] }): string | undefined {
  const env = opts?.env ?? process.env;
  if (env.AGENTHUB_ALLOW_NESTED === '1') return undefined;
  if (env.AGENTHUB_RUN_ID !== undefined) return 'AGENTHUB_RUN_ID set';

  const ancestors = opts?.ancestors
    ? opts.ancestors().map((cmdline, index) => ({ pid: index + 1, cmdline }))
    : readLinuxAncestors();
  for (const ancestor of ancestors) {
    const identity = commandIdentity(ancestor.cmdline);
    if (identity === 'claude') return undefined;
    if (identity === 'opencode' || identity === 'agy') {
      return `${identity} ancestor (pid ${ancestor.pid})`;
    }
  }
  return undefined;
}
