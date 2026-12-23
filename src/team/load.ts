import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { team, type TeamDef } from './define.js';

/** Load and validate the default export of a JavaScript or TypeScript team file. */
export async function loadTeamFile(path: string): Promise<TeamDef> {
  const moduleUrl = pathToFileURL(resolve(path)).href;
  const loaded = await import(moduleUrl) as { default?: unknown };
  if (!loaded || !('default' in loaded)) throw new Error(`team file "${path}" must have a default export`);
  try {
    return team(loaded.default as TeamDef);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`invalid team file "${path}": ${detail}`, { cause: err });
  }
}
