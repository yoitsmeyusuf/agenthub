import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  type Adapter,
  type AgentEvent,
  type EventKind,
  type Session,
  type SessionFilter,
  matchesFilter,
  sessionId,
  summarize,
} from '../model.js';
import { agyRoot } from '../paths.js';
import { extractProtoStrings } from './protostrings.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX32_RE = /^[0-9a-f]{32}$/i;
const RECENT_WRITE_WINDOW_MS = 5000;

interface StepRow {
  idx: number | bigint;
  step_type: string | number | null;
  status: string | number | null;
  metadata: Uint8Array | null;
  step_payload: Uint8Array | null;
}

interface ParsedConversation {
  session: Session;
  items: Array<{ idx: number; event: AgentEvent }>;
  maxIdx: number;
}

function isOpaqueId(s: string): boolean {
  const trimmed = s.trim();
  return UUID_RE.test(trimmed) || HEX32_RE.test(trimmed);
}

function isExistingDir(p: string): boolean {
  if (!isAbsolute(p) || p.includes('\0')) return false;
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function listDbFiles(root: string, warn: (msg: string) => void): Array<{ nativeId: string; path: string }> {
  if (!existsSync(root)) return [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (err) {
    warn(`agy: failed to read root ${root}: ${(err as Error).message}`);
    return [];
  }
  const files: Array<{ nativeId: string; path: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    files.push({
      nativeId: entry.name.slice(0, -3),
      path: join(root, entry.name),
    });
  }
  return files;
}

function fileState(dbPath: string): { sig: string; latestMtimeMs: number } {
  let sig = '';
  let latestMtimeMs = 0;
  for (const candidate of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = statSync(candidate);
      sig += `${st.mtimeMs}:${st.ctimeMs}:${st.size}|`;
      if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
    } catch {
      // ignore missing sidecar
    }
  }
  return { sig, latestMtimeMs };
}

function readConversation(
  dbPath: string,
  nativeId: string,
  warn: (msg: string) => void,
): ParsedConversation | null {
  let fileBirthMs: number;
  let fileMtimeMs: number;
  try {
    const st = statSync(dbPath);
    fileMtimeMs = Math.floor(st.mtimeMs);
    fileBirthMs = st.birthtimeMs > 0 ? Math.floor(st.birthtimeMs) : fileMtimeMs;
  } catch (err) {
    warn(`agy: failed to stat ${basename(dbPath)}: ${(err as Error).message}`);
    return null;
  }

  const uri = `${pathToFileURL(dbPath).href}?mode=ro`;
  let rows: StepRow[];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(uri, { readOnly: true });
    rows = db
      .prepare('SELECT idx, step_type, status, metadata, step_payload FROM steps ORDER BY idx ASC')
      .all() as unknown as StepRow[];
  } catch (err) {
    warn(`agy: failed to read ${basename(dbPath)}: ${(err as Error).message}`);
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }

  const sid = sessionId('agy', nativeId);
  const items: Array<{ idx: number; event: AgentEvent }> = [];
  let project = '';
  let workspaceUri = '';
  let firstTitleString = '';
  let minTs: number | undefined;
  let maxTs: number | undefined;
  let lastStepTs: number | undefined;
  let maxIdx = -1;

  for (const row of rows) {
    const idx = Number(row.idx);
    if (idx > maxIdx) maxIdx = idx;

    const meta = row.metadata instanceof Uint8Array
      ? extractProtoStrings(row.metadata)
      : { strings: [] };
    const payload = row.step_payload instanceof Uint8Array
      ? extractProtoStrings(row.step_payload)
      : { strings: [] };

    const stepTs = meta.ts ?? payload.ts;
    if (stepTs !== undefined) {
      if (minTs === undefined || stepTs < minTs) minTs = stepTs;
      if (maxTs === undefined || stepTs > maxTs) maxTs = stepTs;
      lastStepTs = stepTs;
    }

    const filtered = [...meta.strings, ...payload.strings].filter((s) => !isOpaqueId(s));

    // agy records its workspace as a file:// URI; that beats any plain directory
    // string (plain ones are often tool paths like ~/.gemini/skills).
    if (!workspaceUri) {
      for (const s of filtered) {
        if (s.startsWith('file:///')) {
          let dir: string;
          try {
            dir = decodeURIComponent(s.slice('file://'.length)).replace(/\/+$/, '');
          } catch {
            // skip malformed file:// URIs
            continue;
          }
          if (isExistingDir(dir)) { workspaceUri = dir; break; }
        }
      }
    }
    if (!project) {
      for (const s of filtered) {
        if (isExistingDir(s)) {
          project = s;
          break;
        }
      }
    }

    if (!firstTitleString && filtered.length > 0) {
      firstTitleString = filtered[0]!;
    }

    const stepType = row.step_type !== null && row.step_type !== undefined
      ? String(row.step_type)
      : 'unknown';
    const statusStr = row.status !== null && row.status !== undefined
      ? String(row.status).toLowerCase()
      : '';
    const kind: EventKind = statusStr === 'error' || statusStr === 'failed'
      ? 'error'
      : 'assistant_msg';

    let summary: string;
    let body: string | undefined;
    if (filtered.length > 0) {
      let longest = filtered[0]!;
      for (const s of filtered) {
        if (s.length > longest.length) longest = s;
      }
      summary = summarize(longest);
      body = filtered.join('\n');
    } else {
      summary = `step:${stepType}`;
    }

    items.push({
      idx,
      event: {
        sessionId: sid,
        source: 'agy',
        ts: stepTs ?? lastStepTs ?? fileBirthMs,
        kind,
        actor: 'agy',
        summary,
        ...(body !== undefined ? { body } : {}),
        toolName: `step:${stepType}`,
      },
    });
  }

  const session: Session = {
    id: sid,
    source: 'agy',
    nativeId,
    linkKind: 'none',
    project: workspaceUri || project,
    title: firstTitleString ? summarize(firstTitleString) : nativeId,
    startedAt: minTs ?? fileBirthMs,
    endedAt: maxTs ?? fileMtimeMs,
  };

  return { session, items, maxIdx };
}

/** Read-only adapter for agy conversation SQLite databases with schemaless protobuf step decoding. */
export function agyAdapter(root = agyRoot()): Adapter {
  const warnings: string[] = [];
  const warn = (msg: string) => {
    if (!warnings.includes(msg)) warnings.push(msg);
  };

  return {
    source: 'agy',
    warnings,

    async listSessions(f: SessionFilter): Promise<Session[]> {
      if (f.sources && !f.sources.includes('agy')) return [];
      const files = listDbFiles(root, warn);
      const sessions: Session[] = [];
      for (const file of files) {
        const parsed = readConversation(file.path, file.nativeId, warn);
        if (!parsed) continue;
        if (matchesFilter(parsed.session, f)) {
          sessions.push(parsed.session);
        }
      }
      return sessions;
    },

    async readEvents(id: string): Promise<AgentEvent[]> {
      if (!existsSync(root)) return [];
      const nativeId = id.startsWith('agy:') ? id.slice(4) : id;
      if (!nativeId || nativeId.includes('/') || nativeId.includes('\\')) return [];
      const dbPath = join(root, `${nativeId}.db`);
      if (!existsSync(dbPath)) return [];
      const parsed = readConversation(dbPath, nativeId, warn);
      return parsed ? parsed.items.map((x) => x.event) : [];
    },

    watch(
      f: SessionFilter,
      cb: (e: AgentEvent, s: Session) => void,
      intervalMs = 1000,
    ): () => void {
      if (f.sources && !f.sources.includes('agy')) return () => {};

      const seenMaxIdx = new Map<string, number>();
      const lastSig = new Map<string, string>();

      for (const file of listDbFiles(root, warn)) {
        const state = fileState(file.path);
        lastSig.set(file.nativeId, state.sig);
        const parsed = readConversation(file.path, file.nativeId, warn);
        if (parsed) {
          seenMaxIdx.set(file.nativeId, parsed.maxIdx);
        }
      }

      let stopped = false;
      const poll = () => {
        if (stopped) return;
        const now = Date.now();
        for (const file of listDbFiles(root, warn)) {
          if (stopped) return;
          const state = fileState(file.path);
          const prevSig = lastSig.get(file.nativeId);
          if (prevSig === state.sig && now - state.latestMtimeMs > RECENT_WRITE_WINDOW_MS) {
            continue;
          }
          lastSig.set(file.nativeId, state.sig);
          const parsed = readConversation(file.path, file.nativeId, warn);
          if (!parsed) continue;

          const prevMax = seenMaxIdx.get(file.nativeId) ?? -1;
          if (parsed.maxIdx > prevMax) {
            seenMaxIdx.set(file.nativeId, parsed.maxIdx);
            if (matchesFilter(parsed.session, f)) {
              for (const item of parsed.items) {
                if (item.idx > prevMax) {
                  cb(item.event, parsed.session);
                }
              }
            }
          }
        }
      };

      const timer = setInterval(poll, intervalMs);
      return () => {
        stopped = true;
        clearInterval(timer);
      };
    },
  };
}
