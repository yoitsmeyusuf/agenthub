import { readFileSync } from 'node:fs';
import type { AgentDef } from '../agents/registry.js';

export interface SpawnResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }

export function buildOpencodeArgs(
  agent: AgentDef,
  task: string,
  runId: string,
  opts: { readOnly?: boolean; continueOf?: string },
): string[] {
  const args = ['run', '--agent', opts.readOnly ? 'plan' : (agent.opencodeAgent ?? 'build')];
  if (agent.model) args.push('--model', agent.model);
  args.push('--format', 'json', '--title', `agenthub ${runId}`);
  if (opts.continueOf) args.push('--session', opts.continueOf);
  args.push(task);
  return args;
}

export function buildAgyArgs(
  agent: AgentDef,
  task: string,
  opts: { readOnly?: boolean; continueOf?: string; team?: boolean },
): string[] {
  const mode = opts.readOnly || agent.agyMode === 'read-only' ? 'plan' : 'accept-edits';
  const args = ['--output-format', 'stream-json', '--mode', mode];
  const tier = agent.agyTier ?? 'flash';
  const envKey = tier === 'pro'
    ? 'CLAUDE_PLUGIN_OPTION_TIER_PRO'
    : tier === 'flash-lo'
      ? 'CLAUDE_PLUGIN_OPTION_TIER_FLASH_LO'
      : 'CLAUDE_PLUGIN_OPTION_TIER_FLASH';
  const model = process.env[envKey];
  if (model) args.push('--model', model);
  if (opts.continueOf) args.push('--conversation', opts.continueOf);
  // Headless agy auto-denies MCP tools; allow only the agenthub broker, for this session only.
  if (opts.team) args.push('--settings', JSON.stringify({ permissions: { allow: ['mcp(agenthub/*)'] } }));
  const teamTools = opts.team ? ' and the agenthub team MCP tools' : '';
  const prompt = mode === 'accept-edits'
    ? `Edit files${teamTools ? ' and use the agenthub team MCP tools' : ' only'}; do not run shell commands. ${task}`
    : `Use only file read/search tools${teamTools}; do not run shell commands. ${task}`;
  args.push('-p', prompt);
  return args;
}

export function appendFileBlocks(task: string, files: string[]): string {
  if (!files.length) return task;
  const blocks = files.map((f) => {
    let content = '';
    try { content = readFileSync(f, 'utf8'); } catch { content = `[unable to read: ${f}]`; }
    return `\n\n\`\`\`text:file=${f}\n${content}\n\`\`\``;
  });
  return task + blocks.join('');
}
