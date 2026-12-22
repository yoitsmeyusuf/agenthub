import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAgents, type AgentDef } from './registry.js';

export const AGENTS_BLOCK_START = '<!-- agenthub:agents:start -->';
export const AGENTS_BLOCK_END = '<!-- agenthub:agents:end -->';
const AGENTS_HEADING = '## agenthub ajanları (otomatik)';

function escapeCell(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
}

function formatType(def: AgentDef): string {
  return def.model ? `${def.type} (${def.model})` : def.type;
}

function formatLimits(def: AgentDef): string {
  const parts: string[] = [];
  if (def.limits.perSession !== undefined) {
    parts.push(`${def.limits.perSession}/oturum`);
  }
  if (def.limits.perDay !== undefined) {
    parts.push(`${def.limits.perDay}/gün`);
  }
  if (def.group) {
    parts.push(`grup: ${def.group}`);
  }
  return parts.length > 0 ? parts.join(', ') : '-';
}

/** Renders the marked CLAUDE.md agents section for enabled agents. */
export function renderAgentsBlock(agents: AgentDef[]): string {
  const enabled = agents.filter((a) => !a.disabled);

  const lines: string[] = [
    AGENTS_BLOCK_START,
    'Bu bölüm otomatik üretilir (`agenthub agent ...` ile düzenle, elle değiştirme).',
    '',
    '| Ajan | Tip | Ne için | Limit |',
    '|------|-----|---------|-------|',
  ];

  if (enabled.length === 0) {
    lines.push('| (etkin ajan yok) | - | - | - |');
  } else {
    for (const def of enabled) {
      lines.push(
        `| ${escapeCell(def.name)} | ${escapeCell(formatType(def))} | ${escapeCell(def.description || '-')} | ${escapeCell(formatLimits(def))} |`,
      );
    }
  }

  const noteLines: string[] = [];
  for (const def of enabled) {
    for (const note of def.notes ?? []) {
      const clean = note.replace(/\s+/g, ' ').trim();
      if (clean) {
        noteLines.push(`- **${def.name}**: ${clean}`);
      }
    }
  }
  if (noteLines.length > 0) {
    lines.push('');
    lines.push(...noteLines);
  }

  lines.push('');
  lines.push('Çağrı: `agenthub run <ajan> [--read-only] [--bg] "<görev>"`');
  lines.push(AGENTS_BLOCK_END);

  return lines.join('\n');
}

/** Syncs the generated agents block into `<project>/CLAUDE.md`; returns true when changed. */
export function syncClaudeMd(project: string): boolean {
  const filePath = join(project, 'CLAUDE.md');
  const block = renderAgentsBlock(loadAgents(project));

  if (!existsSync(filePath)) {
    writeFileSync(filePath, `${AGENTS_HEADING}\n\n${block}\n`, 'utf8');
    return true;
  }

  const existing = readFileSync(filePath, 'utf8');
  const startIdx = existing.indexOf(AGENTS_BLOCK_START);

  let next: string;
  if (startIdx === -1) {
    let separator = '';
    if (existing.length > 0) {
      if (existing.endsWith('\n\n')) separator = '';
      else if (existing.endsWith('\n')) separator = '\n';
      else separator = '\n\n';
    }
    next = `${existing}${separator}${AGENTS_HEADING}\n\n${block}\n`;
  } else {
    const endIdx = existing.indexOf(AGENTS_BLOCK_END, startIdx);
    if (endIdx === -1) {
      throw new Error(`Malformed agenthub agents block in ${filePath}: missing end marker`);
    }
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + AGENTS_BLOCK_END.length);
    next = `${before}${block}${after}`;
  }

  if (next === existing) {
    return false;
  }

  writeFileSync(filePath, next, 'utf8');
  return true;
}
