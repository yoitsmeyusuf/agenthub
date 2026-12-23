export type Source = 'claude' | 'opencode' | 'agy' | 'api' | 'team';
export type LinkKind = 'exact' | 'inferred' | 'none';

export interface Session {
  id: string;
  source: Source;
  nativeId: string;
  parentId?: string;
  linkKind: LinkKind;
  project: string;
  title: string;
  agent?: string;
  model?: string;
  startedAt: number;
  endedAt?: number;
  tokens?: { input: number; output: number };
  cost?: number;
  /** Source-specific extras (e.g. Claude subagent toolUseId). */
  meta?: Record<string, unknown>;
}

export type EventKind = 'user_msg' | 'assistant_msg' | 'tool_call' | 'tool_result' | 'delegation' | 'error' | 'team_msg';

export interface AgentEvent {
  sessionId: string;
  source: Source;
  ts: number;
  kind: EventKind;
  actor: string;
  summary: string;
  body?: string;
  toolName?: string;
  callId?: string;
}

export interface SessionFilter {
  project?: string;
  since?: number;
  sources?: Source[];
}

export interface Adapter {
  source: Source;
  warnings: string[];
  listSessions(f: SessionFilter): Promise<Session[]>;
  readEvents(sessionId: string): Promise<AgentEvent[]>;
  watch(f: SessionFilter, cb: (e: AgentEvent, s: Session) => void, intervalMs?: number): () => void;
}

export function sessionId(source: Source, nativeId: string): string {
  return `${source}:${nativeId}`;
}

export function summarize(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : flat.slice(0, max - 1) + '…';
}

/** Applies a SessionFilter to a session (shared by adapters). */
export function matchesFilter(s: Session, f: SessionFilter): boolean {
  if (f.sources && !f.sources.includes(s.source)) return false;
  if (f.project && s.project && s.project !== f.project) return false;
  if (f.since && (s.endedAt ?? s.startedAt) < f.since) return false;
  return true;
}
