import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import type { Source } from '../model.js';
import { startWatch, type WatchItem, type WatchOptions } from '../commands/watch.js';

const SOURCES: Array<Source | 'all'> = ['all', 'claude', 'opencode', 'agy', 'api', 'team'];
const SOURCE_COLORS: Record<Source, string> = {
  claude: '#D97757',
  opencode: 'blue',
  agy: 'green',
  api: 'magenta',
  team: 'cyan',
};

export function WatchApp({ opts }: { opts: WatchOptions }): React.JSX.Element {
  const { exit } = useApp();
  const [items, setItems] = useState<WatchItem[]>([]);
  const [warningCount, setWarningCount] = useState(0);
  const [sourceFilter, setSourceFilter] = useState<Source | 'all'>('all');
  const [showClaudeTools, setShowClaudeTools] = useState(true);
  const [paused, setPaused] = useState(false);
  const [help, setHelp] = useState(false);
  const [detail, setDetail] = useState(false);
  const [selected, setSelected] = useState(-1);
  const [teamOnly, setTeamOnly] = useState(false);
  const pausedRef = useRef(false);
  const queuedRef = useRef<WatchItem[]>([]);

  useEffect(() => {
    return startWatch(opts, (item) => {
      if (pausedRef.current) {
        queuedRef.current.push(item);
        if (queuedRef.current.length > 2000) queuedRef.current.shift();
        return;
      }
      setItems((current) => {
        const withoutPreviousRunState = item.runId
          ? current.filter((entry) => entry.runId !== item.runId)
          : current;
        return [...withoutPreviousRunState.slice(-1999), item];
      });
    }, setWarningCount);
  }, [opts]);

  const filtered = items.filter((item) => {
    if (teamOnly && item.source !== 'team') return false;
    if (sourceFilter !== 'all' && item.source !== sourceFilter) return false;
    if (!showClaudeTools && item.source === 'claude' && (item.kind === 'tool_call' || item.kind === 'tool_result')) return false;
    return true;
  });
  const selectedIndex = selected < 0 ? filtered.length - 1 : Math.min(selected, filtered.length - 1);
  const selectedItem = filtered[selectedIndex];
  const visible = filtered.slice(Math.max(0, selectedIndex - 17), selectedIndex + 1);

  useInput((input, key) => {
    if (input === 'q' || key.escape) {
      exit();
    } else if (input === '?') {
      setHelp((current) => !current);
    } else if (input === 'f') {
      setSourceFilter((current) => SOURCES[(SOURCES.indexOf(current) + 1) % SOURCES.length]!);
      setSelected(-1);
    } else if (input === 'c') {
      setShowClaudeTools((current) => !current);
    } else if (input === 't') {
      setTeamOnly((current) => !current);
      setSelected(-1);
    } else if (input === 'p') {
      const nextPaused = !pausedRef.current;
      pausedRef.current = nextPaused;
      setPaused(nextPaused);
      if (!nextPaused && queuedRef.current.length > 0) {
        const queued = queuedRef.current;
        queuedRef.current = [];
        setItems((current) => queued.reduce((next, item) => {
          const withoutPreviousRunState = item.runId
            ? next.filter((entry) => entry.runId !== item.runId)
            : next;
          return [...withoutPreviousRunState.slice(-1999), item];
        }, current));
      }
    } else if (key.upArrow) {
      setSelected((current) => Math.max(0, (current < 0 ? filtered.length : current) - 1));
    } else if (key.downArrow) {
      setSelected((current) => current < 0 || current >= filtered.length - 1 ? -1 : current + 1);
    } else if (key.return) {
      setDetail((current) => !current);
    }
  });

  if (help) {
    return (
      <Box flexDirection="column">
        <Text bold>agenthub watch — help</Text>
        <Text>↑/↓ scroll · Enter event details · f cycle source · c toggle Claude tool calls · t team events only</Text>
        <Text>p pause/resume · ? close help · q quit</Text>
        <Text dimColor>Press ? or Esc to return.</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Box flexDirection="column" flexGrow={1}>
        {visible.map((item) => (
          <Text
            key={item.key}
            color={SOURCE_COLORS[item.source]}
            dimColor={item.source === 'claude' && (item.kind === 'tool_call' || item.kind === 'tool_result')}
            inverse={item === selectedItem}
          >
            {item.line}
          </Text>
        ))}
        {visible.length === 0 && <Text dimColor>Waiting for activity…</Text>}
      </Box>
      {detail && selectedItem?.body && (
        <Box borderStyle="single" flexDirection="column" paddingX={1}>
          <Text bold>Event detail</Text>
          <Text>{selectedItem.body}</Text>
        </Box>
      )}
      <Text dimColor>{paused ? 'PAUSED · ' : ''}Warnings: {warningCount}</Text>
      <Text dimColor>↑/↓ scroll · Enter detail · f source ({sourceFilter}) · c Claude tools ({showClaudeTools ? 'on' : 'off'}) · t team ({teamOnly ? 'only' : 'off'}) · p pause · ? help · q quit</Text>
    </Box>
  );
}
