import type { AgentEvent, Session, Source } from '../model.js';
import type { TreeNode } from '../linker.js';

const RESET = '\u001b[0m';
const DIM = '\u001b[2m';
const SOURCE_COLORS: Record<Source, string> = {
  claude: '\u001b[38;2;217;119;87m', // #D97757
  opencode: '\u001b[34m',
  agy: '\u001b[32m',
  api: '\u001b[35m',
  team: '\u001b[36m',
};

export interface RenderOptions {
  color: boolean;
  width: number;
  claudeTools: boolean;
  /** Print full event bodies below each event (log's Enter toggle). */
  showBodies?: boolean;
}

export function colorizeSource(source: Source, text = `[${source}]`): string {
  return SOURCE_COLORS[source] + text + RESET;
}

export function isClaudeToolEvent(e: AgentEvent): boolean {
  return e.source === 'claude' && (e.kind === 'tool_call' || e.kind === 'tool_result');
}

function clip(text: string, width: number): string {
  if (width <= 0) return '';
  if (text.length <= width) return text;
  return width === 1 ? '…' : text.slice(0, width - 1) + '…';
}

function formatDuration(startedAt: number, endedAt?: number): string {
  if (endedAt === undefined) return 'active';
  const sec = Math.max(0, Math.floor((endedAt - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec ? `${min}m${remSec}s` : `${min}m`;
  const hours = Math.floor(min / 60);
  const remMin = min % 60;
  if (hours < 24) return remMin ? `${hours}h${remMin}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d${hours % 24}h`;
}

function formatAgentModel(s: Session): string | undefined {
  if (s.agent && s.model) return `${s.agent}/${s.model}`;
  return s.agent ?? s.model;
}

function formatTokens(s: Session): string | undefined {
  return s.tokens ? `${s.tokens.input}/${s.tokens.output} tok` : undefined;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-GB', { hour12: false });
}

/** Parse `30m`, `6h`, `1d`, `1w` or a raw millisecond number into an epoch-ms cutoff. */
export function parseSince(value: string, now = Date.now()): number | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)?$/i.exec(value.trim());
  if (!m) return undefined;
  const amount = Number(m[1]);
  if (!Number.isFinite(amount) || amount < 0) return undefined;
  const unit = (m[2] ?? 'ms').toLowerCase();
  const factor: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 604_800_000,
  };
  return now - Math.round(amount * factor[unit]!);
}

export async function renderTree(
  nodes: TreeNode[],
  eventsOf: (id: string) => Promise<AgentEvent[]>,
  opts: RenderOptions,
): Promise<string> {
  const width = opts.width > 0 ? opts.width : 80;
  const lines: string[] = [];

  const emitNode = async (node: TreeNode, depth: number): Promise<void> => {
    const s = node.session;
    const indent = '  '.repeat(depth);
    const inferred = s.linkKind === 'inferred' ? '~' : '';
    const partList = [s.title, formatAgentModel(s), formatDuration(s.startedAt, s.endedAt), formatTokens(s)]
      .filter((p): p is string => Boolean(p));
    const header = clip(`${indent}${inferred}[${s.source}] ${partList.join(' · ')}`, width);
    lines.push(
      opts.color ? header.replace(`[${s.source}]`, colorizeSource(s.source)) : header,
    );

    let evs: AgentEvent[] = [];
    try {
      evs = await eventsOf(s.id);
    } catch {
      evs = [];
    }
    evs = [...evs].sort((a, b) => a.ts - b.ts);
    const eventIndent = '  '.repeat(depth) + '  ';

    for (const e of evs) {
      if (!opts.claudeTools && isClaudeToolEvent(e)) continue;
      const dim = opts.color && isClaudeToolEvent(e);
      const line = clip(`${eventIndent}${formatTime(e.ts)} ${e.actor} ${e.kind} ${e.summary}`, width);
      lines.push(dim ? DIM + line + RESET : line);

      if (opts.showBodies && e.body) {
        const bodyLines = e.body.split(/\r?\n/).slice(0, 40);
        for (const bodyLine of bodyLines) {
          lines.push(clip(`${eventIndent}    ${bodyLine}`, width));
        }
      }
    }

    for (const child of node.children) {
      await emitNode(child, depth + 1);
    }
  };

  for (const node of nodes) {
    await emitNode(node, 0);
  }
  return lines.join('\n');
}
