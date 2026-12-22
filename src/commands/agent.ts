import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { PassThrough, Writable } from 'node:stream';
import type { Command } from 'commander';
import { syncClaudeMd } from '../agents/claudemd.js';
import {
  addNote,
  getAgent,
  loadAgents,
  removeAgent,
  saveAgent,
  setLimit,
  type AgentDef,
  type AgentType,
} from '../agents/registry.js';
import { saveSecret } from '../agents/secrets.js';

const VALID_TYPES: readonly AgentType[] = [
  'opencode',
  'agy',
  'openai-compatible',
  'anthropic',
];

interface AddCommandOptions {
  name?: string;
  type?: string;
  baseUrl?: string;
  model?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  description?: string;
  notes?: string[];
  perSession?: string;
  perDay?: string;
  group?: string;
  opencodeAgent?: string;
  agyTier?: string;
  agyMode?: string;
}

interface LimitCommandOptions {
  perSession?: string;
  perDay?: string;
  project?: boolean;
}

interface NoteCommandOptions {
  project?: boolean;
}

interface ListCommandOptions {
  project?: string;
}

function maybeSyncClaudeMd(): void {
  const cwd = process.cwd();
  if (existsSync(join(cwd, 'CLAUDE.md'))) {
    syncClaudeMd(cwd);
  }
}

function parseLimitInt(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${label} must be a non-negative integer (got "${raw}")`);
  }
  return n;
}

function formatModelCol(def: AgentDef): string {
  if (def.model) return def.model;
  if (def.opencodeAgent) return `agent:${def.opencodeAgent}`;
  if (def.agyTier) return `${def.agyTier}/${def.agyMode ?? 'read-only'}`;
  return '-';
}

function formatLimitsCol(limits: AgentDef['limits']): string {
  const parts: string[] = [];
  if (limits.perSession !== undefined) parts.push(`${limits.perSession}/sess`);
  if (limits.perDay !== undefined) parts.push(`${limits.perDay}/day`);
  return parts.length > 0 ? parts.join(', ') : '-';
}

function printTable(rows: string[][]): void {
  const widths = rows[0].map((_, col) =>
    Math.max(...rows.map((row) => row[col].length)),
  );
  for (const row of rows) {
    console.log(row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd());
  }
}

interface Prompter {
  ask: (label: string, opts?: { secret?: boolean }) => Promise<string>;
  close: () => void;
}

/** Reads interactive answers, muting readline echo while a secret is typed. */
function createPrompter(): Prompter {
  let muted = false;
  const rlOutput = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) process.stdout.write(chunk, encoding);
      callback();
    },
  });
  Object.defineProperty(rlOutput, 'isTTY', { value: process.stdout.isTTY });
  Object.defineProperty(rlOutput, 'columns', { get: () => process.stdout.columns });

  const tty = Boolean(process.stdin.isTTY);
  if (tty) process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  const feeder = new PassThrough();
  const pending: string[] = [];
  let partial = '';
  let waiting = false;

  const onData = (text: string) => {
    if (tty) {
      feeder.write(text);
      return;
    }
    partial += text;
    let idx: number;
    let delivered = false;
    while ((idx = partial.indexOf('\n')) !== -1) {
      const line = partial.slice(0, idx).replace(/\r$/, '');
      partial = partial.slice(idx + 1);
      if (waiting && !delivered) {
        feeder.write(line + '\n');
        delivered = true;
      } else {
        pending.push(line);
      }
    }
  };
  const onEnd = () => {
    if (tty || partial.length === 0) return;
    const line = partial.replace(/\r$/, '');
    partial = '';
    if (waiting) feeder.write(line + '\n');
    else pending.push(line);
  };
  process.stdin.on('data', onData);
  process.stdin.on('end', onEnd);

  const rl = createInterface({ input: feeder, output: rlOutput, terminal: tty });

  const ask = async (label: string, opts?: { secret?: boolean }): Promise<string> => {
    if (!tty && pending.length > 0) {
      const value = pending.shift()!;
      process.stdout.write(label);
      if (!opts?.secret) process.stdout.write(value + '\n');
      return value.trim();
    }
    waiting = true;
    try {
      if (opts?.secret) {
        process.stdout.write(label);
        muted = true;
        try { return (await rl.question('')).trim(); }
        finally { muted = false; process.stdout.write('\n'); }
      }
      return (await rl.question(label)).trim();
    } finally {
      waiting = false;
    }
  };

  return {
    ask,
    close: () => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      if (tty) process.stdin.setRawMode(false);
      rl.close();
      feeder.end();
      process.stdin.pause();
    },
  };
}

async function promptAddInputs(opts: AddCommandOptions): Promise<{
  def: AgentDef;
  apiKey?: string;
}> {
  const interactive = !opts.name || !opts.type;
  const prompter = interactive ? createPrompter() : undefined;

  const ask = async (label: string, preset?: string, opts?: { secret?: boolean }): Promise<string> => {
    if (preset !== undefined) return preset;
    if (!prompter) return '';
    return prompter.ask(label, opts);
  };

  try {
    const name = await ask('Agent name: ', opts.name);
    if (!name) throw new Error('Agent name is required');

    const rawType = await ask(
      `Type (${VALID_TYPES.join(' | ')}): `,
      opts.type,
    );
    if (!VALID_TYPES.includes(rawType as AgentType)) {
      throw new Error(`Invalid agent type "${rawType}". Expected one of: ${VALID_TYPES.join(', ')}`);
    }
    const type = rawType as AgentType;

    let baseUrl = opts.baseUrl;
    let model = opts.model;
    let apiKeyEnv = opts.apiKeyEnv;
    let apiKey = opts.apiKey;
    let opencodeAgent = opts.opencodeAgent;
    let agyTier = opts.agyTier;
    let agyMode = opts.agyMode;

    if (type === 'openai-compatible' || type === 'anthropic') {
      const defaultBase = type === 'anthropic' ? 'https://api.anthropic.com/v1' : '';
      const baseAnswer = await ask(
        `Base URL${defaultBase ? ` [${defaultBase}]` : ''}: `,
        baseUrl,
      );
      baseUrl = baseAnswer || defaultBase || undefined;

      const modelAnswer = await ask('Model: ', model);
      model = modelAnswer || undefined;

      const defaultEnv = type === 'anthropic' ? 'ANTHROPIC_API_KEY' : '';
      const envAnswer = await ask(
        `API key env var${defaultEnv ? ` [${defaultEnv}]` : ''}: `,
        apiKeyEnv,
      );
      apiKeyEnv = envAnswer || defaultEnv || undefined;

      if (apiKeyEnv && apiKey === undefined && prompter) {
        const keyAnswer = await ask(
          `API key value for ${apiKeyEnv} (optional, stored in secrets.env 0600): `,
          undefined,
          { secret: true },
        );
        if (keyAnswer) apiKey = keyAnswer;
      }
    } else if (type === 'opencode') {
      const oa = (await ask('OpenCode agent (plan | build) [plan]: ', opencodeAgent)) || 'plan';
      if (oa !== 'plan' && oa !== 'build') {
        throw new Error(`Invalid opencodeAgent "${oa}". Expected plan or build.`);
      }
      opencodeAgent = oa;
      const modelAnswer = await ask('Model (optional): ', model);
      model = modelAnswer || undefined;
    } else if (type === 'agy') {
      const tier = (await ask('agy tier (flash | flash-lo | pro) [flash]: ', agyTier)) || 'flash';
      if (tier !== 'flash' && tier !== 'flash-lo' && tier !== 'pro') {
        throw new Error(`Invalid agyTier "${tier}". Expected flash, flash-lo, or pro.`);
      }
      agyTier = tier;
      const mode =
        (await ask('agy mode (read-only | accept-edits) [read-only]: ', agyMode)) || 'read-only';
      if (mode !== 'read-only' && mode !== 'accept-edits') {
        throw new Error(`Invalid agyMode "${mode}". Expected read-only or accept-edits.`);
      }
      agyMode = mode;
      const modelAnswer = await ask('Model override (optional): ', model);
      model = modelAnswer || undefined;
    }

    const description =
      (await ask('Description: ', opts.description)) || `${type} agent ${name}`;

    let notes: string[];
    if (opts.notes && opts.notes.length > 0) {
      notes = opts.notes;
    } else if (prompter) {
      const noteLine = await ask('Notes (optional): ');
      notes = noteLine ? [noteLine] : [];
    } else {
      notes = [];
    }

    const perSessionRaw =
      opts.perSession !== undefined
        ? opts.perSession
        : prompter
          ? await ask('Limit per session (optional integer): ')
          : undefined;
    const perDayRaw =
      opts.perDay !== undefined
        ? opts.perDay
        : prompter
          ? await ask('Limit per day (optional integer): ')
          : undefined;

    const perSession = parseLimitInt(perSessionRaw, '--per-session');
    const perDay = parseLimitInt(perDayRaw, '--per-day');

    const limits: AgentDef['limits'] = {};
    if (perSession !== undefined) limits.perSession = perSession;
    if (perDay !== undefined) limits.perDay = perDay;

    const def: AgentDef = {
      name,
      type,
      description,
      notes,
      limits,
      ...(model ? { model } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(opts.group ? { group: opts.group } : {}),
      ...(opencodeAgent ? { opencodeAgent: opencodeAgent as 'plan' | 'build' } : {}),
      ...(agyTier ? { agyTier: agyTier as 'flash' | 'flash-lo' | 'pro' } : {}),
      ...(agyMode ? { agyMode: agyMode as 'read-only' | 'accept-edits' } : {}),
    };

    return { def, apiKey };
  } finally {
    prompter?.close();
  }
}

/** Registers `agenthub agent <add|list|remove|note|limit>` subcommands. */
export function registerAgentCommands(program: Command): void {
  const agent = program
    .command('agent')
    .description('Manage registered agents, guidance notes, and usage limits');

  agent
    .command('add')
    .description('Add or update an agent definition (interactive when flags omitted)')
    .option('--name <name>', 'Agent name')
    .option('--type <type>', 'Agent type (opencode|agy|openai-compatible|anthropic)')
    .option('--base-url <url>', 'API base URL')
    .option('--model <model>', 'Model identifier')
    .option('--api-key-env <env>', 'Environment variable holding the API key')
    .option('--api-key <value>', 'API key value to store in secrets.env (0600)')
    .option('--description <text>', 'Short description')
    .option('--notes <notes...>', 'Guidance notes for callers')
    .option('--per-session <n>', 'Max runs per Claude session')
    .option('--per-day <n>', 'Max runs per 24 hours')
    .option('--group <group>', 'Shared limit group name')
    .option('--opencode-agent <agent>', 'OpenCode agent mode (plan|build)')
    .option('--agy-tier <tier>', 'agy tier (flash|flash-lo|pro)')
    .option('--agy-mode <mode>', 'agy mode (read-only|accept-edits)')
    .action(async (opts: AddCommandOptions) => {
      try {
        const { def, apiKey } = await promptAddInputs(opts);
        saveAgent(def);
        if (apiKey && def.apiKeyEnv) {
          saveSecret(def.apiKeyEnv, apiKey);
        }
        maybeSyncClaudeMd();
        console.log(`Saved agent "${def.name}" (${def.type}).`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Error: ${msg}`);
        process.exitCode = 2;
      }
    });

  agent
    .command('list')
    .description('List available agents, limits, and note counts')
    .option('--project <dir>', 'Project directory for overrides', process.cwd())
    .action((opts: ListCommandOptions) => {
      const defs = loadAgents(opts.project);
      const rows: string[][] = [['NAME', 'TYPE', 'MODEL', 'LIMITS', 'NOTES']];
      for (const def of defs) {
        const nameLabel = def.disabled ? `${def.name} (disabled)` : def.name;
        rows.push([
          nameLabel,
          def.type,
          formatModelCol(def),
          formatLimitsCol(def.limits),
          String(def.notes.length),
        ]);
      }
      printTable(rows);
    });

  agent
    .command('remove <name>')
    .description('Remove a custom agent definition')
    .action((name: string) => {
      const existing = getAgent(name);
      if (!existing) {
        console.error(`Error: Agent "${name}" not found.`);
        process.exitCode = 2;
        return;
      }
      if (!removeAgent(name)) {
        console.error(`Error: Builtin agent "${name}" cannot be removed.`);
        process.exitCode = 2;
        return;
      }
      maybeSyncClaudeMd();
      console.log(`Removed agent "${name}".`);
    });

  agent
    .command('note <name> <text>')
    .description('Append a guidance note to an agent')
    .option('--project', 'Store in the current project overrides instead of global')
    .action((name: string, text: string, opts: NoteCommandOptions) => {
      const project = opts.project ? process.cwd() : undefined;
      if (!getAgent(name, project)) {
        console.error(`Error: Unknown agent "${name}".`);
        process.exitCode = 2;
        return;
      }
      addNote(name, text, project ? { project } : undefined);
      maybeSyncClaudeMd();
      console.log(`Added note to "${name}"${project ? ' (project)' : ''}.`);
    });

  agent
    .command('limit <name>')
    .description('Set per-session or per-day limits on an agent')
    .option('--per-session <n>', 'Max runs per Claude session')
    .option('--per-day <n>', 'Max runs per 24 hours')
    .option('--project', 'Store in the current project overrides instead of global')
    .action((name: string, opts: LimitCommandOptions) => {
      try {
        const perSession = parseLimitInt(opts.perSession, '--per-session');
        const perDay = parseLimitInt(opts.perDay, '--per-day');
        if (perSession === undefined && perDay === undefined) {
          console.error('Error: Specify at least one of --per-session or --per-day.');
          process.exitCode = 2;
          return;
        }
        const project = opts.project ? process.cwd() : undefined;
        if (!getAgent(name, project)) {
          console.error(`Error: Unknown agent "${name}".`);
          process.exitCode = 2;
          return;
        }
        const limits: AgentDef['limits'] = {};
        if (perSession !== undefined) limits.perSession = perSession;
        if (perDay !== undefined) limits.perDay = perDay;

        setLimit(name, limits, project ? { project } : undefined);
        maybeSyncClaudeMd();
        console.log(`Updated limits for "${name}"${project ? ' (project)' : ''}.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Error: ${msg}`);
        process.exitCode = 2;
      }
    });
}
