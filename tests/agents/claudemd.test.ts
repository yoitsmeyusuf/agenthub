import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import {
  AGENTS_BLOCK_END,
  AGENTS_BLOCK_START,
  renderAgentsBlock,
  syncClaudeMd,
} from '../../src/agents/claudemd.js';
import { addNote, saveAgent, setLimit, type AgentDef } from '../../src/agents/registry.js';
import { registerSyncCommand } from '../../src/commands/sync.js';
import { overridesFile } from '../../src/paths.js';

const savedEnv = { ...process.env };
let tempHome: string;
let tempProject: string;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'agenthub-claudemd-home-'));
  tempProject = mkdtempSync(join(tmpdir(), 'agenthub-claudemd-proj-'));
  process.env.AGENTHUB_HOME = tempHome;
});

afterEach(() => {
  process.env = { ...savedEnv };
  rmSync(tempHome, { recursive: true, force: true });
  rmSync(tempProject, { recursive: true, force: true });
});

describe('renderAgentsBlock', () => {
  it('renders markers, table, notes, limits, call syntax, and omits disabled agents', () => {
    const agents: AgentDef[] = [
      {
        name: 'opencode:plan',
        type: 'opencode',
        opencodeAgent: 'plan',
        description: 'Salt okunur keşif | plan',
        notes: ['Sadece analiz yap', 'Değişiklik öner'],
        limits: { perSession: 3, perDay: 10 },
      },
      {
        name: 'hidden-agent',
        type: 'anthropic',
        description: 'Should not appear',
        notes: ['Secret note'],
        limits: { perSession: 1 },
        disabled: true,
      },
      {
        name: 'qwen',
        type: 'openai-compatible',
        model: 'qwen3-coder',
        description: 'Hızlı kodlama',
        notes: [],
        limits: {},
      },
    ];

    const block = renderAgentsBlock(agents);
    const lines = block.split('\n');

    expect(lines[0]).toBe(AGENTS_BLOCK_START);
    expect(lines[lines.length - 1]).toBe(AGENTS_BLOCK_END);
    expect(block).toContain('`agenthub agent ...` ile düzenle, elle değiştirme');
    expect(block).toContain('| Ajan | Tip | Ne için | Limit |');
    expect(block).toContain('| opencode:plan | opencode | Salt okunur keşif \\| plan | 3/oturum, 10/gün |');
    expect(block).toContain('| qwen | openai-compatible (qwen3-coder) | Hızlı kodlama | - |');
    expect(block).toContain('- **opencode:plan**: Sadece analiz yap');
    expect(block).toContain('- **opencode:plan**: Değişiklik öner');
    expect(block).toContain('agenthub run <ajan> [--read-only] [--bg] "<görev>"');
    expect(block).not.toContain('hidden-agent');
    expect(block).not.toContain('Secret note');
  });
});

describe('syncClaudeMd', () => {
  it('appends block under heading when absent and is idempotent on second sync', () => {
    const claudeMdPath = join(tempProject, 'CLAUDE.md');
    const initial = '# Proje Rehberi\n\nMevcut kurallar burada (Türkçe karakterler: ğüşiöç).\n';
    writeFileSync(claudeMdPath, initial, 'utf8');

    const firstChanged = syncClaudeMd(tempProject);
    expect(firstChanged).toBe(true);

    const afterFirst = readFileSync(claudeMdPath, 'utf8');
    expect(afterFirst.startsWith(initial)).toBe(true);
    expect(afterFirst).toContain('## agenthub ajanları (otomatik)\n\n' + AGENTS_BLOCK_START);
    expect(afterFirst).toContain(AGENTS_BLOCK_END);
    expect(afterFirst).toContain('opencode:plan');

    const secondChanged = syncClaudeMd(tempProject);
    expect(secondChanged).toBe(false);
    expect(readFileSync(claudeMdPath, 'utf8')).toBe(afterFirst);
  });

  it('keeps content before and after delimiters byte-identical on update', () => {
    const claudeMdPath = join(tempProject, 'CLAUDE.md');
    const before = '# Başlık\n\nÖzel içerik\t\r\n\n## agenthub ajanları (otomatik)\n\n';
    const after = '\n\n## Son Bölüm\n\nBuna dokunma!\n';
    const stale = `${before}${AGENTS_BLOCK_START}\neski içerik\n${AGENTS_BLOCK_END}${after}`;
    writeFileSync(claudeMdPath, stale, 'utf8');

    addNote('opencode:plan', 'Test notu', { project: tempProject });
    setLimit('opencode:plan', { perSession: 2 }, { project: tempProject });

    const changed = syncClaudeMd(tempProject);
    expect(changed).toBe(true);

    const updated = readFileSync(claudeMdPath, 'utf8');
    const startIdx = updated.indexOf(AGENTS_BLOCK_START);
    const endIdx = updated.indexOf(AGENTS_BLOCK_END);

    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);
    expect(Buffer.from(updated.slice(0, startIdx), 'utf8')).toEqual(Buffer.from(before, 'utf8'));
    expect(
      Buffer.from(updated.slice(endIdx + AGENTS_BLOCK_END.length), 'utf8'),
    ).toEqual(Buffer.from(after, 'utf8'));
    expect(updated).toContain('- **opencode:plan**: Test notu');
    expect(updated).toContain('2/oturum');
    expect(updated).not.toContain('eski içerik');
  });

  it('omits disabled custom and project-overridden agents', () => {
    const claudeMdPath = join(tempProject, 'CLAUDE.md');
    writeFileSync(claudeMdPath, '# Test\n', 'utf8');

    saveAgent({
      name: 'disabled-custom',
      type: 'anthropic',
      description: 'Devre dışı özel ajan',
      notes: ['Görünmemeli'],
      limits: {},
      disabled: true,
    });

    const ovFile = overridesFile(tempProject);
    mkdirSync(dirname(ovFile), { recursive: true });
    writeFileSync(ovFile, JSON.stringify({ 'opencode:build': { disabled: true } }), 'utf8');

    syncClaudeMd(tempProject);
    const content = readFileSync(claudeMdPath, 'utf8');

    expect(content).not.toContain('disabled-custom');
    expect(content).not.toContain('Görünmemeli');
    expect(content).not.toContain('opencode:build');
    expect(content).toContain('opencode:plan');
  });

  it('creates CLAUDE.md when missing and throws on unclosed marker', () => {
    const claudeMdPath = join(tempProject, 'CLAUDE.md');
    expect(syncClaudeMd(tempProject)).toBe(true);
    expect(readFileSync(claudeMdPath, 'utf8')).toContain('## agenthub ajanları (otomatik)');
    expect(syncClaudeMd(tempProject)).toBe(false);

    writeFileSync(claudeMdPath, `${AGENTS_BLOCK_START}\nunclosed`, 'utf8');
    expect(() => syncClaudeMd(tempProject)).toThrow(/missing end marker/);
  });
});

describe('registerSyncCommand', () => {
  it('syncs CLAUDE.md for --project', async () => {
    const claudeMdPath = join(tempProject, 'CLAUDE.md');
    writeFileSync(claudeMdPath, '# CLI Test\n', 'utf8');

    const program = new Command();
    registerSyncCommand(program);
    await program.parseAsync(['node', 'agenthub', 'sync-claude-md', '--project', tempProject]);

    const content = readFileSync(claudeMdPath, 'utf8');
    expect(content).toContain(AGENTS_BLOCK_START);
    expect(content).toContain(AGENTS_BLOCK_END);
    expect(content).toContain('opencode:plan');
  });
});
