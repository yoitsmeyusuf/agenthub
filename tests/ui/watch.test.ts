import { afterEach, describe, expect, it } from 'vitest';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWatchPlain } from '../../src/commands/watch.js';

const SESSION_ID = '11111111-1111-1111-1111-111111111111';
const envKeys = ['AGENTHUB_HOME', 'AGENTHUB_DATA', 'AGENTHUB_CLAUDE_ROOT', 'AGENTHUB_OPENCODE_DB', 'AGENTHUB_AGY_ROOT'] as const;
const previousEnv = new Map<string, string | undefined>();
let tempRoot = '';

function rememberAndSetEnv(key: typeof envKeys[number], value: string): void {
  if (!previousEnv.has(key)) previousEnv.set(key, process.env[key]);
  process.env[key] = value;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(predicate()).toBe(true);
}

afterEach(async () => {
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previousEnv.clear();
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  tempRoot = '';
});

describe('watch plain mode', () => {
  it('prints Claude delegations with their run agent and task from synthetic stores', async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'agenthub-watch-'));
    const claudeRoot = join(tempRoot, 'claude');
    const dataRoot = join(tempRoot, 'data');
    const configRoot = join(tempRoot, 'config');
    for (const [key, value] of [
      ['AGENTHUB_HOME', configRoot],
      ['AGENTHUB_DATA', dataRoot],
      ['AGENTHUB_CLAUDE_ROOT', claudeRoot],
      ['AGENTHUB_OPENCODE_DB', join(tempRoot, 'missing-opencode.db')],
      ['AGENTHUB_AGY_ROOT', join(tempRoot, 'missing-agy')],
    ] as const) rememberAndSetEnv(key, value);

    const projectDir = process.cwd().replace(/[^A-Za-z0-9]/g, '-');
    const claudeProject = join(claudeRoot, projectDir);
    await mkdir(claudeProject, { recursive: true });
    const sessionFile = join(claudeProject, `${SESSION_ID}.jsonl`);
    await writeFile(sessionFile, JSON.stringify({
      type: 'user',
      uuid: 'user-1',
      cwd: process.cwd(),
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'please delegate this task' },
    }) + '\n', 'utf8');

    const output: string[] = [];
    const stop = await runWatchPlain({ intervalMs: 25 }, (line) => output.push(line));
    try {
      await appendFile(sessionFile, JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-1',
        cwd: process.cwd(),
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: 'toolu-watch-1',
            name: 'Bash',
            input: { command: 'agenthub run opencode:plan "inspect the watch feature"' },
          }],
        },
      }) + '\n', 'utf8');

      const runsFile = join(dataRoot, 'runs.jsonl');
      await mkdir(dataRoot, { recursive: true });
      await appendFile(runsFile, JSON.stringify({
        runId: 'run_watch_test',
        ts: Date.now(),
        cwd: process.cwd(),
        agent: 'opencode:plan',
        agentType: 'opencode',
        parentClaudeSession: SESSION_ID,
        parentLink: 'exact',
        task: 'inspect the watch feature',
        status: 'running',
      }) + '\n', 'utf8');

      await waitFor(() => output.some((line) => line.includes('claude → opencode:plan')));
      expect(output.join('\n')).toContain('"inspect the watch feature"');
      expect(output.join('\n')).toContain('⏳');
    } finally {
      stop();
    }
  });

  it('does not drop a newer delegation just because an older run exists in the same Claude session', async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'agenthub-watch-'));
    const claudeRoot = join(tempRoot, 'claude');
    const dataRoot = join(tempRoot, 'data');
    const configRoot = join(tempRoot, 'config');
    for (const [key, value] of [
      ['AGENTHUB_HOME', configRoot],
      ['AGENTHUB_DATA', dataRoot],
      ['AGENTHUB_CLAUDE_ROOT', claudeRoot],
      ['AGENTHUB_OPENCODE_DB', join(tempRoot, 'missing-opencode.db')],
      ['AGENTHUB_AGY_ROOT', join(tempRoot, 'missing-agy')],
    ] as const) rememberAndSetEnv(key, value);

    const projectDir = process.cwd().replace(/[^A-Za-z0-9]/g, '-');
    const claudeProject = join(claudeRoot, projectDir);
    await mkdir(claudeProject, { recursive: true });
    const sessionFile = join(claudeProject, `${SESSION_ID}.jsonl`);
    await writeFile(sessionFile, JSON.stringify({
      type: 'user',
      uuid: 'user-1',
      cwd: process.cwd(),
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'please delegate two tasks' },
    }) + '\n', 'utf8');

    await mkdir(dataRoot, { recursive: true });
    await appendFile(join(dataRoot, 'runs.jsonl'), JSON.stringify({
      runId: 'run_watch_old',
      ts: Date.now() - 10_000,
      cwd: process.cwd(),
      agent: 'opencode:plan',
      agentType: 'opencode',
      parentClaudeSession: SESSION_ID,
      parentLink: 'exact',
      task: 'first delegated task',
      status: 'succeeded',
      exitCode: 0,
    }) + '\n', 'utf8');

    const output: string[] = [];
    const stop = await runWatchPlain({ intervalMs: 25 }, (line) => output.push(line));
    try {
      await appendFile(sessionFile, JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-1',
        cwd: process.cwd(),
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: 'toolu-watch-2',
            name: 'Bash',
            input: { command: 'opencode run --agent plan "second delegated task"' },
          }],
        },
      }) + '\n', 'utf8');

      await waitFor(() => output.some((line) => line.includes('second delegated task')));
      expect(output.join('\n')).toContain('"second delegated task"');
    } finally {
      stop();
    }
  });
});
