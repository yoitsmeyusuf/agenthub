import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useApp, useInput, useWindowSize } from 'ink';
import type { TreeNode } from '../linker.js';
import type { AgentEvent, Source } from '../model.js';
import { renderTree } from './render.js';

export interface LogAppProps {
  roots: TreeNode[];
  eventsOf: (id: string) => Promise<AgentEvent[]>;
  warnings?: string[];
  color?: boolean;
  width?: number;
  /** Enable keyboard handling (requires a raw-mode capable stdin). */
  interactive?: boolean;
}

const SOURCE_CYCLE: Array<Source | undefined> = [undefined, 'claude', 'opencode', 'agy', 'api', 'team'];
const SOURCE_HEX: Record<Source, string> = {
  claude: '#D97757',
  opencode: 'blue',
  agy: 'green',
  api: 'magenta',
  team: 'cyan',
};
const HINTS = '↑/↓ select · Enter bodies · f source · c claude tools · / search · q quit';

function formatAge(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function clip(text: string, width: number): string {
  if (width <= 0) return '';
  return text.length <= width ? text : text.slice(0, Math.max(0, width - 1)) + '…';
}

export function LogApp({
  roots,
  eventsOf,
  warnings = [],
  color = true,
  width,
  interactive = true,
}: LogAppProps): React.ReactElement {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [selected, setSelected] = useState(0);
  const [sourceFilter, setSourceFilter] = useState<Source | undefined>(undefined);
  const [showClaudeTools, setShowClaudeTools] = useState(false);
  const [showBodies, setShowBodies] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [treeText, setTreeText] = useState('');

  const totalWidth = width ?? Math.max(60, columns);
  const leftWidth = Math.min(40, Math.max(20, Math.floor(totalWidth * 0.4)));
  const rightWidth = Math.max(30, totalWidth - leftWidth - 3);
  const bodyHeight = Math.max(6, rows - 4);

  const visibleRoots = useMemo(() => {
    const q = query.trim().toLowerCase();
    return roots.filter((n) =>
      (!sourceFilter || n.session.source === sourceFilter) &&
      (!q || n.session.title.toLowerCase().includes(q)),
    );
  }, [roots, sourceFilter, query]);

  const active = visibleRoots[Math.min(selected, Math.max(0, visibleRoots.length - 1))];

  useEffect(() => {
    let alive = true;
    if (!active) {
      setTreeText('');
      return;
    }
    void renderTree([active], eventsOf, {
      color,
      width: rightWidth,
      claudeTools: showClaudeTools,
      showBodies,
    }).then((text) => {
      if (alive) setTreeText(text);
    });
    return () => { alive = false; };
  }, [active, eventsOf, color, rightWidth, showClaudeTools, showBodies]);

  useInput((input, key) => {
    if (searching) {
      if (key.return || key.escape) {
        setSearching(false);
        return;
      }
      if (key.backspace || key.delete) {
        setQuery((q) => q.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setQuery((q) => q + input);
      }
      return;
    }
    if (input === 'q' || (key.ctrl && input === 'c')) {
      exit();
    } else if (key.upArrow) {
      setSelected((i) => Math.max(0, i - 1));
    } else if (key.downArrow) {
      setSelected((i) => Math.min(Math.max(0, visibleRoots.length - 1), i + 1));
    } else if (key.return) {
      setShowBodies((b) => !b);
    } else if (input === 'f') {
      setSourceFilter((cur) => SOURCE_CYCLE[(SOURCE_CYCLE.indexOf(cur) + 1) % SOURCE_CYCLE.length]);
      setSelected(0);
    } else if (input === 'c') {
      setShowClaudeTools((b) => !b);
    } else if (input === '/') {
      setSearching(true);
      setQuery('');
    }
  }, { isActive: interactive });

  const status = [
    `source: ${sourceFilter ?? 'all'}`,
    `claude tools: ${showClaudeTools ? 'on' : 'off'}`,
    showBodies ? 'bodies: on' : undefined,
    searching ? `/${query}` : query ? `search: ${query}` : undefined,
    warnings.length ? `warnings: ${warnings.length}` : undefined,
  ].filter(Boolean).join('  ·  ');

  return (
    <Box flexDirection="column" width={totalWidth}>
      <Box flexDirection="row" height={bodyHeight}>
        <Box width={leftWidth} flexDirection="column" borderStyle="single" borderTop={false} borderBottom={false} borderLeft={false}>
          {visibleRoots.length === 0 ? (
            <Text dimColor>  no sessions</Text>
          ) : (
            visibleRoots.slice(0, bodyHeight).map((node, i) => {
              const s = node.session;
              const isActive = i === Math.min(selected, visibleRoots.length - 1);
              const row = clip(
                `${isActive ? '> ' : '  '}[${s.source}] ${s.title} · ${formatAge(s.startedAt)} · ${node.children.length} child`,
                leftWidth - 2,
              );
              return (
                <Text
                  key={s.id}
                  color={color ? SOURCE_HEX[s.source] : undefined}
                  bold={isActive}
                  dimColor={!isActive}
                  wrap="truncate-end"
                >
                  {row}
                </Text>
              );
            })
          )}
        </Box>
        <Box flexGrow={1} flexDirection="column" paddingLeft={1}>
          <Text>{treeText || (active ? 'loading…' : 'select a session')}</Text>
        </Box>
      </Box>
      <Text dimColor>{status}</Text>
      <Text dimColor>{HINTS}</Text>
    </Box>
  );
}

export default LogApp;
