/**
 * Cross-source session linker (`buildTree`).
 *
 * Contract with `apiAdapter` (`src/adapters/api.ts`):
 * - Run-linked sessions have `source === 'api'` and carry
 *   `meta: { childSource: 'opencode' | 'agy', childSessionId: string }`
 *   (where `childSessionId` is either the child's native ID or full `<childSource>:<nativeId>` ID).
 * - The linker attaches the matching `opencode`/`agy` session as an exact child of the
 *   `api:<runId>` node without replacing the `api` delegation node, unless the child
 *   already has an existing `parentId`.
 *
 * Contract with `claudeAdapter` (`src/adapters/claude.ts`):
 * - Subagent sessions have `source === 'claude'`, `parentId`, `linkKind: 'exact'`, and
 *   `meta: { toolUseId: string }`.
 * - The linker sets `viaEvent` on the subagent node to the parent's matching `tool_call`
 *   or `delegation` event (`callId === toolUseId`).
 */

import type { AgentEvent, Session } from './model.js';
import { sessionId } from './model.js';

export interface TreeNode {
  session: Session;
  children: TreeNode[];
  viaEvent?: AgentEvent;
}

const INFER_WINDOW_MS = 30_000;
const AGENTHUB_RUN_RE = /\bagenthub\s+run\b/;
const DIRECT_DELEGATION_RE = /\bopencode\s+run\b|\bagy-delegate\b|\bagy\s+-p\b/;

/** Claude stores tool input as JSON in `body`; match against the real Bash command text. */
function commandText(ev: AgentEvent): string {
  const raw = ev.body ?? ev.summary;
  try {
    const parsed = JSON.parse(raw) as { command?: unknown };
    if (parsed && typeof parsed.command === 'string') return parsed.command;
  } catch { /* not JSON: use as-is */ }
  return raw;
}

function isDirectExternalCall(ev: AgentEvent): boolean {
  const hay = commandText(ev);
  return !AGENTHUB_RUN_RE.test(hay) && DIRECT_DELEGATION_RE.test(hay);
}

function expectedLaunches(ev: AgentEvent): { opencode: number; agy: number; total: number } {
  // body holds the full tool input; summary is a truncated copy of it, so never count both.
  const hay = commandText(ev);
  const opencode = (hay.match(/\bopencode\s+run\b/g) ?? []).length;
  const agy = (hay.match(/\bagy-delegate\b|\bagy\b[^\n|;&]*\s-p\b/g) ?? []).length;
  return { opencode, agy, total: opencode + agy };
}

function isAgenthubRunCall(ev: AgentEvent): boolean {
  const hay = commandText(ev);
  return AGENTHUB_RUN_RE.test(hay);
}

export async function buildTree(
  sessions: Session[],
  eventsOf: (id: string) => Promise<AgentEvent[]>,
): Promise<TreeNode[]> {
  const nodes = new Map<string, TreeNode>();
  for (const raw of sessions) {
    if (nodes.has(raw.id)) continue;
    nodes.set(raw.id, {
      session: { ...raw, ...(raw.meta ? { meta: { ...raw.meta } } : {}) },
      children: [],
    });
  }

  const createsCycle = (parentId: string, childId: string): boolean => {
    let cur: string | undefined = parentId;
    const seen = new Set<string>();
    while (cur) {
      if (cur === childId) return true;
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = nodes.get(cur)?.session.parentId;
    }
    return false;
  };

  // Rule 1: Existing `parentId` (exact or recorded) is preserved and wins over Rules 2 & 3.

  // Rule 2: Run-linked opencode/agy children attach under their `api:<runId>` delegation node.
  const apiNodes = [...nodes.values()]
    .filter((n) => n.session.source === 'api')
    .sort((a, b) => a.session.startedAt - b.session.startedAt || a.session.id.localeCompare(b.session.id));

  for (const apiNode of apiNodes) {
    const meta = apiNode.session.meta;
    if (!meta) continue;
    const childSource = meta.childSource;
    const childSessionId = meta.childSessionId;
    if (
      (childSource !== 'opencode' && childSource !== 'agy') ||
      typeof childSessionId !== 'string' ||
      childSessionId.length === 0
    ) {
      continue;
    }
    const targetId = childSessionId.startsWith(`${childSource}:`)
      ? childSessionId
      : sessionId(childSource, childSessionId);
    const childNode = nodes.get(targetId);
    if (!childNode || childNode.session.source !== childSource) continue;
    if (childNode.session.parentId) continue;
    if (createsCycle(apiNode.session.id, childNode.session.id)) continue;

    childNode.session.parentId = apiNode.session.id;
    childNode.session.linkKind = 'exact';
  }

  // Team visibility: Claude -> team -> member run -> ask_agent child run.
  // Resolve the team first, then member runs, and only finally parentRun children.
  const teamNodes = [...nodes.values()].filter((n) => n.session.source === 'team');

  for (const teamNode of teamNodes) {
    const teamId = teamNode.session.nativeId;
    const members = apiNodes
      .filter((n) => n.session.meta?.team === teamId)
      .sort((a, b) => a.session.startedAt - b.session.startedAt || a.session.id.localeCompare(b.session.id));

    const firstMember = members.find((n) => !n.session.meta?.parentRun);
    if (firstMember) {
      const claudeId = firstMember.session.parentId;
      if (
        typeof claudeId === 'string' &&
        nodes.has(claudeId) &&
        !teamNode.session.parentId &&
        !createsCycle(claudeId, teamNode.session.id)
      ) {
        teamNode.session.parentId = claudeId;
        teamNode.session.linkKind = 'exact';
      }
    }

    for (const member of members) {
      if (member.session.meta?.parentRun) continue;
      if (!createsCycle(teamNode.session.id, member.session.id)) {
        member.session.parentId = teamNode.session.id;
        member.session.linkKind = 'exact';
      }
    }
  }

  for (const apiNode of apiNodes) {
    const parentRun = apiNode.session.meta?.parentRun;
    if (typeof parentRun !== 'string') continue;
    const parentNode = nodes.get(sessionId('api', parentRun));
    if (
      parentNode &&
      !createsCycle(parentNode.session.id, apiNode.session.id)
    ) {
      apiNode.session.parentId = parentNode.session.id;
      apiNode.session.linkKind = 'exact';
    }
  }

  // Lazy cached event loader so each Claude session's events are fetched at most once.
  const eventsCache = new Map<string, AgentEvent[]>();
  const getEvents = async (id: string): Promise<AgentEvent[]> => {
    const cached = eventsCache.get(id);
    if (cached) return cached;
    try {
      const evs = await eventsOf(id);
      eventsCache.set(id, evs);
      return evs;
    } catch {
      eventsCache.set(id, []);
      return [];
    }
  };

  // Rule 3: Inferred links from Claude Bash delegation events not already explained by a run.
  const hasUnparentedExternal = [...nodes.values()].some(
    (n) => (n.session.source === 'opencode' || n.session.source === 'agy') && !n.session.parentId,
  );

  if (hasUnparentedExternal) {
    const claudeNodes = [...nodes.values()].filter((n) => n.session.source === 'claude');
    await Promise.all(claudeNodes.map((n) => getEvents(n.session.id)));

    const delegations: Array<{ claudeNode: TreeNode; event: AgentEvent }> = [];
    for (const claudeNode of claudeNodes) {
      const evs = eventsCache.get(claudeNode.session.id) ?? [];
      for (const event of evs) {
        if (event.kind === 'delegation' && event.toolName === 'Bash') {
          delegations.push({ claudeNode, event });
        }
      }
    }

    delegations.sort(
      (a, b) => a.event.ts - b.event.ts || a.claudeNode.session.id.localeCompare(b.claudeNode.session.id),
    );

    const claimedApiIds = new Set<string>();

    for (const { claudeNode, event } of delegations) {
      // Check whether this Bash delegation event is already explained by an `api` run.
      if (!isDirectExternalCall(event)) {
        const explainingApi = apiNodes.find((apiNode) => {
          if (claimedApiIds.has(apiNode.session.id)) return false;
          const sameParent = apiNode.session.parentId === claudeNode.session.id;
          const sameUnparentedProject =
            !apiNode.session.parentId &&
            Boolean(claudeNode.session.project) &&
            apiNode.session.project === claudeNode.session.project;
          if (!sameParent && !sameUnparentedProject) return false;
          const delta = apiNode.session.startedAt - event.ts;
          return delta >= 0 && delta <= INFER_WINDOW_MS;
        });
        if (explainingApi) {
          claimedApiIds.add(explainingApi.session.id);
          if (!explainingApi.viaEvent) explainingApi.viaEvent = event;
          continue;
        }
        if (isAgenthubRunCall(event)) {
          continue;
        }
      }

      if (!claudeNode.session.project) continue;

      // One Bash call may launch several agents (parallel fan-out): link as many
      // children per source as the command text launches; unknown count -> 1.
      const want = expectedLaunches(event);
      const picked: TreeNode[] = [];
      for (const source of ['opencode', 'agy'] as const) {
        const limit = want.total === 0 ? 1 : want[source];
        if (limit === 0) continue;
        const cands = [...nodes.values()]
          .filter((cand) => {
            if (cand.session.source !== source) return false;
            if (cand.session.parentId) return false;
            if (cand.session.project !== claudeNode.session.project) return false;
            const delta = cand.session.startedAt - event.ts;
            if (delta < 0 || delta > INFER_WINDOW_MS) return false;
            return !createsCycle(claudeNode.session.id, cand.session.id);
          })
          .sort((x, y) => x.session.startedAt - y.session.startedAt || x.session.id.localeCompare(y.session.id));
        picked.push(...cands.slice(0, limit));
      }
      if (want.total === 0 && picked.length > 1) {
        picked.sort((x, y) => x.session.startedAt - y.session.startedAt || x.session.id.localeCompare(y.session.id));
        picked.length = 1;
      }
      for (const best of picked) {
        best.session.parentId = claudeNode.session.id;
        best.session.linkKind = 'inferred';
        best.viaEvent = event;
      }
    }
  }

  // Rule 4: Attach `viaEvent` for Claude subagents matching `meta.toolUseId` -> parent `callId`.
  const subagents = [...nodes.values()].filter(
    (n) =>
      n.session.source === 'claude' &&
      typeof n.session.parentId === 'string' &&
      nodes.has(n.session.parentId) &&
      typeof n.session.meta?.toolUseId === 'string' &&
      n.session.meta.toolUseId.length > 0,
  );

  const subagentParentIds = [...new Set(subagents.map((n) => n.session.parentId!))];
  await Promise.all(subagentParentIds.map((pid) => getEvents(pid)));

  for (const sub of subagents) {
    const parentEvents = eventsCache.get(sub.session.parentId!) ?? [];
    const toolUseId = sub.session.meta!.toolUseId as string;
    const match = parentEvents.find(
      (e) => e.callId === toolUseId && (e.kind === 'tool_call' || e.kind === 'delegation'),
    );
    if (match) {
      sub.viaEvent = match;
    }
  }

  // Assemble forest safely (preventing cycles) and sort: roots desc, children asc.
  const roots: TreeNode[] = [];
  const linkedParent = new Map<string, string>();
  const wouldCloseCycle = (childId: string, parentId: string): boolean => {
    let cur: string | undefined = parentId;
    while (cur) {
      if (cur === childId) return true;
      cur = linkedParent.get(cur);
    }
    return false;
  };

  for (const node of nodes.values()) {
    const pid = node.session.parentId;
    if (pid && pid !== node.session.id && nodes.has(pid) && !wouldCloseCycle(node.session.id, pid)) {
      linkedParent.set(node.session.id, pid);
      nodes.get(pid)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortChildren = (node: TreeNode): void => {
    node.children.sort(
      (a, b) => a.session.startedAt - b.session.startedAt || a.session.id.localeCompare(b.session.id),
    );
    for (const child of node.children) sortChildren(child);
  };

  roots.sort(
    (a, b) => b.session.startedAt - a.session.startedAt || a.session.id.localeCompare(b.session.id),
  );
  for (const root of roots) sortChildren(root);

  return roots;
}
