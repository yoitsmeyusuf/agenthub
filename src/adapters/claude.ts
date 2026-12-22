import { readdir, readFile, stat, open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Adapter, AgentEvent, EventKind, Session, SessionFilter } from '../model.js';
import { matchesFilter, sessionId, summarize } from '../model.js';
import { claudeRoot } from '../paths.js';

interface JsonRecord {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  isSidechain?: boolean;
  isMeta?: boolean;
  cwd?: string;
  sessionId?: string;
  timestamp?: string;
  agentId?: string;
  message?: {
    role?: string;
    content?: unknown;
    model?: string;
  };
  // ai-title records
  title?: string;
  [k: string]: unknown;
}

interface ContentBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

function isUuidDir(name: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name);
}

function safeJson(line: string): JsonRecord | null {
  try {
    return JSON.parse(line) as JsonRecord;
  } catch {
    return null;
  }
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content as ContentBlock[]) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      // tool_result content can be nested
      if (b.type === 'tool_result' && b.content !== undefined) {
        const inner = textFromContent(b.content);
        if (inner) parts.push(inner);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function toolResultText(block: ContentBlock): string {
  const c = block.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    const parts: string[] = [];
    for (const item of c as ContentBlock[]) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.text === 'string') parts.push(item.text);
      else if (typeof (item as Record<string, unknown>).content === 'string') {
        parts.push(String((item as Record<string, unknown>).content));
      }
    }
    return parts.join('\n');
  }
  if (c == null) return '';
  return JSON.stringify(c);
}

function isDelegationTool(name: string, input: unknown): boolean {
  if (name === 'Agent' || name === 'Task') return true;
  if (name === 'Bash') {
    const cmd = typeof (input as Record<string, unknown> | null)?.command === 'string'
      ? String((input as Record<string, unknown>).command)
      : '';
    return /agenthub run|opencode run|agy-delegate|\bagy\s+-p\b/.test(cmd);
  }
  return false;
}

function formatToolSummary(name: string, input: unknown): string {
  let detail = '';
  if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    if (name === 'Bash' && typeof obj.command === 'string') {
      detail = obj.command;
    } else {
      try {
        detail = JSON.stringify(input);
      } catch {
        detail = String(input);
      }
    }
  } else if (input !== undefined) {
    detail = String(input);
  }
  const trimmed = detail.replace(/\s+/g, ' ').trim();
  const maxDetail = 120;
  const short = trimmed.length <= maxDetail ? trimmed : trimmed.slice(0, maxDetail - 1) + '…';
  return short ? `${name}: ${short}` : name;
}

async function readLines(file: string): Promise<{ records: JsonRecord[]; badLines: number }> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return { records: [], badLines: 0 };
  }
  // Only parse complete lines. A trailing fragment without a final newline is
  // likely a partially-written line (watch writes are append-only); do not warn.
  const hasTrailingNewline = raw.endsWith('\n');
  const parts = raw.split('\n');
  if (!hasTrailingNewline) parts.pop();
  const lines = parts.filter((l) => l.trim().length > 0);
  const records: JsonRecord[] = [];
  let badLines = 0;
  for (const line of lines) {
    const rec = safeJson(line);
    if (!rec) {
      badLines++;
      continue;
    }
    records.push(rec);
  }
  return { records, badLines };
}

function sessionFromRecords(
  nativeId: string,
  records: JsonRecord[],
  opts: { parentId?: string; linkKind: Session['linkKind']; agent?: string; meta?: Record<string, unknown> },
): Session | null {
  if (records.length === 0) return null;
  let project = '';
  let title = '';
  let lastAiTitle = '';
  let firstUserText = '';
  let startedAt = Number.POSITIVE_INFINITY;
  let endedAt = 0;
  for (const r of records) {
    if (!project && typeof r.cwd === 'string' && r.cwd) project = r.cwd;
    const ts = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN;
    if (!Number.isNaN(ts)) {
      if (ts < startedAt) startedAt = ts;
      if (ts > endedAt) endedAt = ts;
    }
    if (r.type === 'ai-title' && typeof r.title === 'string' && r.title) {
      lastAiTitle = r.title;
    }
    if (!firstUserText && r.type === 'user' && !r.isMeta) {
      const t = textFromContent(r.message?.content);
      if (t.trim()) firstUserText = t;
    }
  }
  title = lastAiTitle || summarize(firstUserText || nativeId);
  if (!Number.isFinite(startedAt)) startedAt = 0;
  return {
    id: sessionId('claude', nativeId),
    source: 'claude',
    nativeId,
    parentId: opts.parentId,
    linkKind: opts.linkKind,
    project,
    title,
    agent: opts.agent,
    startedAt,
    endedAt: endedAt || undefined,
    meta: opts.meta,
  };
}

function eventsFromRecords(sessionNativeId: string, records: JsonRecord[]): AgentEvent[] {
  const sid = sessionId('claude', sessionNativeId);
  const out: AgentEvent[] = [];
  for (const r of records) {
    if (r.isMeta) continue;
    if (r.type !== 'user' && r.type !== 'assistant') continue;
    const ts = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN;
    const when = Number.isNaN(ts) ? 0 : ts;
    const content = r.message?.content;

    if (r.type === 'user') {
      if (typeof content === 'string') {
        const text = content.trim();
        if (text) {
          out.push({ sessionId: sid, source: 'claude', ts: when, kind: 'user_msg', actor: 'user', summary: summarize(text), body: text });
        }
        continue;
      }
      if (Array.isArray(content)) {
        for (const block of content as ContentBlock[]) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'tool_result') {
            const text = toolResultText(block);
            out.push({
              sessionId: sid,
              source: 'claude',
              ts: when,
              kind: 'tool_result',
              actor: 'tool',
              summary: summarize(text || '(empty result)'),
              body: text || undefined,
              callId: typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined,
            });
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            out.push({ sessionId: sid, source: 'claude', ts: when, kind: 'user_msg', actor: 'user', summary: summarize(block.text), body: block.text });
          }
          // skip thinking and other block types
        }
      }
      continue;
    }

    // assistant
    if (Array.isArray(content)) {
      for (const block of content as ContentBlock[]) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          out.push({
            sessionId: sid,
            source: 'claude',
            ts: when,
            kind: 'assistant_msg',
            actor: 'assistant',
            summary: summarize(block.text),
            body: block.text,
          });
        } else if (block.type === 'tool_use') {
          const name = typeof block.name === 'string' ? block.name : 'tool';
          const kind: EventKind = isDelegationTool(name, block.input) ? 'delegation' : 'tool_call';
          let body: string | undefined;
          if (block.input !== undefined) {
            try { body = JSON.stringify(block.input, null, 2); } catch { body = String(block.input); }
          }
          out.push({
            sessionId: sid,
            source: 'claude',
            ts: when,
            kind,
            actor: 'assistant',
            summary: formatToolSummary(name, block.input),
            body,
            toolName: name,
            callId: typeof block.id === 'string' ? block.id : undefined,
          });
        }
        // skip thinking, etc.
      }
    } else if (typeof content === 'string' && content.trim()) {
      out.push({ sessionId: sid, source: 'claude', ts: when, kind: 'assistant_msg', actor: 'assistant', summary: summarize(content), body: content });
    }
  }
  return out;
}

async function listProjectDirs(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => join(root, e.name));
  } catch {
    return [];
  }
}

async function listSessionFiles(projectDir: string): Promise<string[]> {
  try {
    const entries = await readdir(projectDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.jsonl') && isUuidDir(e.name.slice(0, -'.jsonl'.length)))
      .map((e) => join(projectDir, e.name));
  } catch {
    return [];
  }
}

interface SubagentInfo {
  nativeId: string;
  file: string;
  meta: { agentType?: string; toolUseId?: string; parentSessionId?: string };
}

async function listSubagents(projectDir: string, parentUuid: string): Promise<SubagentInfo[]> {
  const subDir = join(projectDir, parentUuid, 'subagents');
  let entries;
  try {
    entries = await readdir(subDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: SubagentInfo[] = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.startsWith('agent-') || !e.name.endsWith('.jsonl')) continue;
    const agentId = e.name.slice('agent-'.length, -'.jsonl'.length);
    const file = join(subDir, e.name);
    const metaFile = join(subDir, `agent-${agentId}.meta.json`);
    let meta: SubagentInfo['meta'] = {};
    try {
      meta = JSON.parse(await readFile(metaFile, 'utf8')) as SubagentInfo['meta'];
    } catch {
      // meta may be missing; still surface the session
    }
    out.push({ nativeId: `${parentUuid}/agent-${agentId}`, file, meta });
  }
  return out;
}

export function claudeAdapter(root = claudeRoot()): Adapter {
  const warnings: string[] = [];
  let warnedParse = false;

  const warnParse = (file: string) => {
    if (warnedParse) return;
    warnedParse = true;
    warnings.push(`claude: skipped unparseable records in ${file}`);
  };

  async function loadSessionFile(file: string): Promise<JsonRecord[]> {
    const { records, badLines } = await readLines(file);
    if (badLines > 0) warnParse(file);
    return records;
  }

  return {
    source: 'claude',
    warnings,

    async listSessions(f: SessionFilter): Promise<Session[]> {
      const result: Session[] = [];
      const projDirs = await listProjectDirs(root);
      for (const projDir of projDirs) {
        const files = await listSessionFiles(projDir);
        for (const file of files) {
          const base = file.split('/').pop()!;
          const uuid = base.slice(0, -'.jsonl'.length);
          const records = await loadSessionFile(file);
          const sess = sessionFromRecords(uuid, records, { linkKind: 'none' });
          if (sess && matchesFilter(sess, f)) result.push(sess);

          // subagents
          const subs = await listSubagents(projDir, uuid);
          for (const sub of subs) {
            const subRecords = await loadSessionFile(sub.file);
            const child = sessionFromRecords(sub.nativeId, subRecords, {
              parentId: sessionId('claude', uuid),
              linkKind: 'exact',
              agent: sub.meta.agentType,
              meta: sub.meta.toolUseId ? { toolUseId: sub.meta.toolUseId } : undefined,
            });
            if (child && matchesFilter(child, f)) result.push(child);
          }
        }
      }
      return result.sort((a, b) => a.startedAt - b.startedAt);
    },

    async readEvents(targetSessionId: string): Promise<AgentEvent[]> {
      // targetSessionId is like "claude:<nativeId>"
      const prefix = 'claude:';
      const nativeId = targetSessionId.startsWith(prefix) ? targetSessionId.slice(prefix.length) : targetSessionId;

      // subagent?
      const slash = nativeId.indexOf('/agent-');
      const projDirs = await listProjectDirs(root);
      for (const projDir of projDirs) {
        if (slash !== -1) {
          const parentUuid = nativeId.slice(0, slash);
          const agentPart = nativeId.slice(slash + 1); // agent-<id>
          const file = join(projDir, parentUuid, 'subagents', `${agentPart}.jsonl`);
          try {
            await stat(file);
          } catch {
            continue;
          }
          const records = await loadSessionFile(file);
          return eventsFromRecords(nativeId, records);
        } else {
          const file = join(projDir, `${nativeId}.jsonl`);
          try {
            await stat(file);
          } catch {
            continue;
          }
          const records = await loadSessionFile(file);
          return eventsFromRecords(nativeId, records);
        }
      }
      return [];
    },

    watch(f: SessionFilter, cb: (e: AgentEvent, s: Session) => void, intervalMs = 1000): () => void {
      // per-file state: byte offset and a leftover partial line buffer
      const offsets = new Map<string, number>();
      const leftovers = new Map<string, string>();
      const knownSessions = new Map<string, Session>(); // file -> session
      let stopped = false;
      let timer: NodeJS.Timeout | null = null;

      const ensureSession = async (file: string, nativeId: string, parent?: { parentId: string; agent?: string; toolUseId?: string }): Promise<Session | null> => {
        const cached = knownSessions.get(file);
        if (cached && cached.project) return cached;
        const records = await loadSessionFile(file);
        const sess = sessionFromRecords(nativeId, records, parent
          ? { parentId: parent.parentId, linkKind: 'exact', agent: parent.agent, meta: parent.toolUseId ? { toolUseId: parent.toolUseId } : undefined }
          : { linkKind: 'none' });
        if (sess) {
          // Cache only when project is known; otherwise keep rechecking so a
          // later cwd-bearing record can resolve the session's project.
          // If we already had a cached session (empty project), update it in
          // place so any external references see the resolved project.
          if (!cached || sess.project) {
            knownSessions.set(file, sess);
          } else {
            // keep existing cached (empty project) but refresh mutable fields
            cached.title = sess.title;
            cached.startedAt = sess.startedAt;
            cached.endedAt = sess.endedAt;
            return cached;
          }
        }
        return sess ?? cached ?? null;
      };

      const poll = async () => {
        if (stopped) return;
        const projDirs = await listProjectDirs(root);
        for (const projDir of projDirs) {
          const files = await listSessionFiles(projDir);
          for (const file of files) {
            const base = file.split('/').pop()!;
            const uuid = base.slice(0, -'.jsonl'.length);
            await pollFile(file, uuid, undefined, f, cb, offsets, leftovers, ensureSession);
            // subagents
            const subs = await listSubagents(projDir, uuid);
            for (const sub of subs) {
              await pollFile(sub.file, sub.nativeId, { parentId: sessionId('claude', uuid), agent: sub.meta.agentType, toolUseId: sub.meta.toolUseId }, f, cb, offsets, leftovers, ensureSession);
            }
          }
        }
      };

      const loop = async () => {
        if (stopped) return;
        try {
          await poll();
        } catch {
          // ignore poll errors; next tick will retry
        }
        if (!stopped) timer = setTimeout(loop, intervalMs);
      };

      // kick off
      void loop();

      return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
      };
    },
  };
}

async function pollFile(
  file: string,
  nativeId: string,
  parent: { parentId: string; agent?: string; toolUseId?: string } | undefined,
  f: SessionFilter,
  cb: (e: AgentEvent, s: Session) => void,
  offsets: Map<string, number>,
  _leftovers: Map<string, string>,
  ensureSession: (file: string, nativeId: string, parent?: { parentId: string; agent?: string; toolUseId?: string }) => Promise<Session | null>,
): Promise<void> {
  let st;
  try {
    st = await stat(file);
  } catch {
    return;
  }
  const prev = offsets.get(file) ?? 0;
  if (st.size < prev) {
    // file truncated/rotated; reset
    offsets.set(file, 0);
  }
  const offset = offsets.get(file) ?? 0;
  if (st.size === offset) return;

  let fh;
  try {
    fh = await open(file, 'r');
  } catch {
    return;
  }
  try {
    const len = st.size - offset;
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, offset);
    if (bytesRead <= 0) return;
    const chunk = buf.subarray(0, bytesRead);
    // Operate on bytes: only process complete lines up to and including the last 0x0A.
    let lastNl = -1;
    for (let i = chunk.length - 1; i >= 0; i--) {
      if (chunk[i] === 0x0a) { lastNl = i; break; }
    }
    if (lastNl < 0) {
      // No complete line yet; re-read from same offset next tick.
      return;
    }
    const completeBytes = chunk.subarray(0, lastNl + 1);
    offsets.set(file, offset + completeBytes.length);

    const text = completeBytes.toString('utf8');
    const completeLines = text.split('\n').filter((l) => l.trim().length > 0);
    if (completeLines.length === 0) return;

    const sess = await ensureSession(file, nativeId, parent);
    if (!sess || !matchesFilter(sess, f)) return;

    for (const line of completeLines) {
      const rec = safeJson(line);
      if (!rec) continue;
      const evs = eventsFromRecords(nativeId, [rec]);
      for (const ev of evs) cb(ev, sess);
    }
  } finally {
    await fh.close();
  }
}
