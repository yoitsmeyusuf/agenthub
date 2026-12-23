import { describe, expect, it } from 'vitest';
import type { TeamEvent } from '../../src/team/channel.js';
import { teamEventSummary } from '../../src/adapters/team.js';

function ev(kind: TeamEvent['kind'], extra: Partial<TeamEvent> = {}): TeamEvent {
  return { id: 'ev_test', ts: 1, teamId: 'demo-202612221930', runId: 'run_1', agent: 'opencode:build', kind, ...extra };
}

describe('team adapter summaries', () => {
  it('maps team event kinds to the exact watch summaries', () => {
    expect(teamEventSummary('message', ev('message', { to: 'all', text: 'hello' }))).toBe('→ all: hello');
    expect(teamEventSummary('claim', ev('claim', { paths: ['src/x.ts'] }))).toBe('⚑ src/x.ts');
    expect(teamEventSummary('release', ev('release', { paths: ['src/x.ts'] }))).toBe('⚐ src/x.ts');
    expect(teamEventSummary('step', ev('step', { action: 'implemented' }))).toBe('· implemented');
    expect(teamEventSummary('interface_change', ev('interface_change', { symbol: 'watch()', file: 'src/watch.ts' }))).toBe('⇄ watch() (src/watch.ts)');
    expect(teamEventSummary('done', ev('done', { summary: 'ready' }))).toBe('✓ ready');
    expect(teamEventSummary('ask', ev('ask', { to: 'opencode:plan' }))).toBe('? opencode:plan');
    expect(teamEventSummary('answer', ev('answer', { agent: 'opencode:plan' }))).toBe('↩ opencode:plan');
  });
});
