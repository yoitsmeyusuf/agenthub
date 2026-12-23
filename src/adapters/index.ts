import type { Adapter, Session, SessionFilter, Source } from '../model.js';
import { claudeAdapter } from './claude.js';
import { opencodeAdapter } from './opencode.js';
import { agyAdapter } from './agy.js';
import { apiAdapter } from './api.js';
import { teamAdapter } from './team.js';

export { claudeAdapter, opencodeAdapter, agyAdapter, apiAdapter, teamAdapter };

export function allAdapters(sources?: Source[]): Adapter[] {
  const factories: Array<[Source, () => Adapter]> = [
    ['claude', () => claudeAdapter()],
    ['opencode', () => opencodeAdapter()],
    ['agy', () => agyAdapter()],
    ['api', () => apiAdapter()],
    ['team', () => teamAdapter()],
  ];
  return factories
    .filter(([src]) => !sources || sources.includes(src))
    .map(([, create]) => create());
}

export async function collectSessions(
  f: SessionFilter = {},
  adapters: Adapter[] = allAdapters(f.sources),
): Promise<{ sessions: Session[]; warnings: string[] }> {
  const active = f.sources
    ? adapters.filter((a) => f.sources!.includes(a.source))
    : adapters;

  const results = await Promise.all(
    active.map(async (adapter) => {
      try {
        const list = await adapter.listSessions(f);
        return { sessions: list, warnings: [...adapter.warnings] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          sessions: [] as Session[],
          warnings: [...adapter.warnings, `${adapter.source}: ${msg}`],
        };
      }
    }),
  );

  const sessions: Session[] = [];
  const warnings: string[] = [];
  for (const r of results) {
    sessions.push(...r.sessions);
    for (const w of r.warnings) {
      if (!warnings.includes(w)) warnings.push(w);
    }
  }
  return { sessions, warnings };
}
