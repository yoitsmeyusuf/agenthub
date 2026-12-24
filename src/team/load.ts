import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { team, type TeamDef } from './define.js';

let teamImportHookRegistered = false;

function registerTeamImportHook(): void {
  if (teamImportHookRegistered) return;
  const builtModuleUrl = new URL('./define.js', import.meta.url);
  const teamModuleUrl = existsSync(fileURLToPath(builtModuleUrl))
    ? builtModuleUrl.href
    : new URL('./define.ts', import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'agenthub/team') return { url: teamModuleUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  teamImportHookRegistered = true;
}

/** Load and validate the default export of a JavaScript or TypeScript team file. */
export async function loadTeamFile(path: string): Promise<TeamDef> {
  registerTeamImportHook();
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
