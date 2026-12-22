import { describe, expect, it } from 'vitest';
import type { AgentEvent, Session } from '../../src/model.js';
import type { TreeNode } from '../../src/linker.js';
import { renderTree, parseSince } from '../../src/ui/render.js';

const T0 = Date.parse('2026-12-22T12:00:00.000Z');
const ts = (sec: number) => T0 + sec * 1000;

function session(over: Partial<Session> & Pick<Session, 'id' | 'source' | 'title' | 'startedAt'>): Session {
  return {
    nativeId: over.id.split(':').slice(1).join(':'),
    linkKind: 'none',
    project: '/proj',
    ...over,
  };
}

function ev(over: Partial<AgentEvent> & Pick<AgentEvent, 'ts' | 'kind' | 'actor' | 'summary'>): AgentEvent {
  return { sessionId: 'claude:root', source: 'claude', ...over };
}

function fixture(): TreeNode[] {
  const root: Session = session({
    id: 'claude:root',
    source: 'claude',
    title: 'Root task',
    agent: 'claude-sonnet',
    model: 'claude-code',
    startedAt: ts(0),
    endedAt: ts(5),
    tokens: { input: 100, output: 50 },
  });
  const child: Session = session({
    id: 'opencode:ses_1',
    source: 'opencode',
    title: 'Child task',
    agent: 'plan',
    model: 'github-copilot/auto',
    parentId: 'claude:root',
    linkKind: 'inferred',
    startedAt: ts(2),
    endedAt: ts(4),
    tokens: { input: 20, output: 10 },
  });
  return [{
    session: root,
    children: [{ session: child, children: [] }],
  }];
}

const events = new Map<string, AgentEvent[]>([
  ['claude:root', [
    ev({ ts: ts(0), kind: 'user_msg', actor: 'user', summary: 'hello there' }),
    ev({
      ts: ts(1), kind: 'tool_call', actor: 'claude',
      summary: 'Bash {"command":"opencode run ..."}', toolName: 'Bash',
    }),
    ev({
      ts: ts(1), kind: 'delegation', actor: 'claude',
      summary: 'Bash opencode run "x"', toolName: 'Bash',
    }),
    ev({ ts: ts(2), kind: 'tool_result', actor: 'claude', summary: 'ok', toolName: 'Bash' }),
  ]],
  ['opencode:ses_1', [
    ev({ ts: ts(3), source: 'opencode', kind: 'assistant_msg', actor: 'opencode', summary: 'done' }),
  ]],
]);

const eventsOf = async (id: string): Promise<AgentEvent[]> => events.get(id) ?? [];

describe('renderTree', () => {
  it('renders a 2-level tree with ~ for inferred links and hides Claude own tools', async () => {
    const out = await renderTree(fixture(), eventsOf, { color: false, width: 120, claudeTools: false });
    expect(out).toBe([
      '[claude] Root task · claude-sonnet/claude-code · 5s · 100/50 tok',
      '  12:00:00 user user_msg hello there',
      '  12:00:01 claude delegation Bash opencode run "x"',
      '  ~[opencode] Child task · plan/github-copilot/auto · 2s · 20/10 tok',
      '    12:00:03 opencode assistant_msg done',
    ].join('\n'));
  });

  it('shows Claude own tool calls when claudeTools is true', async () => {
    const out = await renderTree(fixture(), eventsOf, { color: false, width: 120, claudeTools: true });
    expect(out).toBe([
      '[claude] Root task · claude-sonnet/claude-code · 5s · 100/50 tok',
      '  12:00:00 user user_msg hello there',
      '  12:00:01 claude tool_call Bash {"command":"opencode run ..."}',
      '  12:00:01 claude delegation Bash opencode run "x"',
      '  12:00:02 claude tool_result ok',
      '  ~[opencode] Child task · plan/github-copilot/auto · 2s · 20/10 tok',
      '    12:00:03 opencode assistant_msg done',
    ].join('\n'));
  });

  it('dims Claude own tool calls and colors source tags when color is true', async () => {
    const out = await renderTree(fixture(), eventsOf, { color: true, width: 120, claudeTools: true });
    expect(out).toBe([
      '\u001b[38;2;217;119;87m[claude]\u001b[0m Root task · claude-sonnet/claude-code · 5s · 100/50 tok',
      '  12:00:00 user user_msg hello there',
      '\u001b[2m  12:00:01 claude tool_call Bash {"command":"opencode run ..."}\u001b[0m',
      '  12:00:01 claude delegation Bash opencode run "x"',
      '\u001b[2m  12:00:02 claude tool_result ok\u001b[0m',
      '  ~\u001b[34m[opencode]\u001b[0m Child task · plan/github-copilot/auto · 2s · 20/10 tok',
      '    12:00:03 opencode assistant_msg done',
    ].join('\n'));
  });

  it('clips lines to width and optionally prints event bodies', async () => {
    const nodes = fixture();
    const out = await renderTree(nodes, eventsOf, {
      color: false, width: 44, claudeTools: false, showBodies: true,
    });
    expect(out.split('\n').every((line) => line.length <= 44)).toBe(true);
    expect(out).toContain('…');

    const withBodies = await renderTree(
      [{ session: nodes[0]!.session, children: [] }],
      async () => [ev({ ts: ts(0), kind: 'assistant_msg', actor: 'claude', summary: 'first', body: 'line one\nline two' })],
      { color: false, width: 120, claudeTools: false, showBodies: true },
    );
    expect(withBodies).toBe([
      '[claude] Root task · claude-sonnet/claude-code · 5s · 100/50 tok',
      '  12:00:00 claude assistant_msg first',
      '      line one',
      '      line two',
    ].join('\n'));
  });

  it('survives failing eventsOf and empty trees', async () => {
    expect(await renderTree([], eventsOf, { color: false, width: 80, claudeTools: false })).toBe('');
    expect(await renderTree(fixture(), async () => { throw new Error('boom'); }, {
      color: false, width: 80, claudeTools: false,
    })).toContain('[claude] Root task');
  });
});

describe('parseSince', () => {
  it('parses duration suffixes', () => {
    const now = Date.parse('2026-12-22T12:00:00.000Z');
    expect(now - parseSince('30m', now)!).toBe(30 * 60_000);
    expect(now - parseSince('6h', now)!).toBe(6 * 3600_000);
    expect(now - parseSince('1d', now)!).toBe(24 * 3600_000);
    expect(now - parseSince('5000', now)!).toBe(5000);
    expect(parseSince('bogus', now)).toBeUndefined();
  });
});
