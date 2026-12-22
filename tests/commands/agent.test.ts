import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Command } from 'commander';
import { registerAgentCommands } from '../../src/commands/agent.js';

const SECRET = 'sk-ant-secret-do-not-echo-123456';

const savedEnv = { ...process.env };
const savedCwd = process.cwd();
let home: string;

interface FakeTTY extends PassThrough {
  isTTY: true;
  setRawMode: (mode: boolean) => this;
}

function makeFakeTTY(): FakeTTY {
  const tty = new PassThrough() as FakeTTY;
  tty.isTTY = true;
  tty.setRawMode = () => tty;
  return tty;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(predicate()).toBe(true);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agenthub-agent-cmd-'));
  process.env.AGENTHUB_HOME = home;
  process.chdir(home);
});

afterEach(() => {
  process.chdir(savedCwd);
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

async function runInteractiveAdd(answers: Array<{ prompt: string; answer: string }>): Promise<string> {
  const input = makeFakeTTY();
  const originalStdin = process.stdin;
  const originalStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const captured: string[] = [];
  Object.defineProperty(process, 'stdin', { value: input, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
    captured.push(String(chunk));
    return true;
  });
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    captured.push(args.map(String).join(' ') + '\n');
  });

  try {
    const program = new Command();
    registerAgentCommands(program);
    const pending = program.parseAsync(['node', 'agenthub', 'agent', 'add', '--name', 'test-api']);
    for (const { prompt, answer } of answers) {
      const soFar = () => captured.join('');
      await waitFor(() => soFar().includes(prompt));
      input.write(answer + '\n');
    }
    await pending;
    return captured.join('');
  } finally {
    vi.restoreAllMocks();
    Object.defineProperty(process, 'stdin', { value: originalStdin, configurable: true });
    if (originalStdoutIsTTY) Object.defineProperty(process.stdout, 'isTTY', originalStdoutIsTTY);
    else delete (process.stdout as any).isTTY;
    input.destroy();
    expect(write).toBeTruthy();
    expect(log).toBeTruthy();
  }
}

describe('agent add interactive prompts', () => {
  it('does not echo the API key to stdout', async () => {
    const output = await runInteractiveAdd([
      { prompt: 'Type (', answer: 'openai-compatible' },
      { prompt: 'Base URL', answer: 'https://example.test/v1' },
      { prompt: 'Model: ', answer: 'm1' },
      { prompt: 'API key env var', answer: 'TEST_API_KEY' },
      { prompt: 'API key value for TEST_API_KEY', answer: SECRET },
      { prompt: 'Description: ', answer: 'Test API agent' },
      { prompt: 'Notes (optional): ', answer: '' },
      { prompt: 'Limit per session', answer: '' },
      { prompt: 'Limit per day', answer: '' },
    ]);

    expect(output).toContain('API key value for TEST_API_KEY');
    expect(output).toContain('Saved agent "test-api"');
    expect(output).not.toContain(SECRET);
    const saved = JSON.parse(readFileSync(join(home, 'agents.json'), 'utf8'));
    expect(JSON.stringify(saved)).not.toContain(SECRET);
    expect(readFileSync(join(home, 'secrets.env'), 'utf8')).toContain(SECRET);
  });

  it('uses the /v1 Anthropic Messages API base URL by default', async () => {
    const output = await runInteractiveAdd([
      { prompt: 'Type (', answer: 'anthropic' },
      { prompt: 'Base URL', answer: '' },
      { prompt: 'Model: ', answer: 'claude-sonnet-4-5' },
      { prompt: 'API key env var', answer: '' },
      { prompt: 'API key value for ANTHROPIC_API_KEY', answer: SECRET },
      { prompt: 'Description: ', answer: 'Anthropic agent' },
      { prompt: 'Notes (optional): ', answer: '' },
      { prompt: 'Limit per session', answer: '' },
      { prompt: 'Limit per day', answer: '' },
    ]);

    expect(output).not.toContain(SECRET);
    const saved = JSON.parse(readFileSync(join(home, 'agents.json'), 'utf8'));
    expect(saved.agents[0].baseUrl).toBe('https://api.anthropic.com/v1');
  });
});
