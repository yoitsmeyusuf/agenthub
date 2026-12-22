import { homedir } from 'node:os';
import { join } from 'node:path';

const home = () => homedir();

export const configDir = () => process.env.AGENTHUB_HOME ?? join(home(), '.config', 'agenthub');
export const dataDir = () => process.env.AGENTHUB_DATA ?? join(home(), '.local', 'share', 'agenthub');
export const agentsFile = () => join(configDir(), 'agents.json');
export const secretsFile = () => join(configDir(), 'secrets.env');
export const runsFile = () => join(dataDir(), 'runs.jsonl');
export const runDir = (runId: string) => join(dataDir(), 'runs', runId);
export const overridesFile = (project: string) => join(project, '.agenthub', 'overrides.json');

export const claudeRoot = () => process.env.AGENTHUB_CLAUDE_ROOT ?? join(home(), '.claude', 'projects');
export const opencodeDb = () => process.env.AGENTHUB_OPENCODE_DB ?? join(home(), '.local', 'share', 'opencode', 'opencode.db');
export const agyRoot = () => process.env.AGENTHUB_AGY_ROOT ?? join(home(), '.gemini', 'antigravity-cli', 'conversations');

export function claudeProjectDirName(absPath: string): string {
  return absPath.replace(/[^A-Za-z0-9]/g, '-');
}
