import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { agentsFile, overridesFile } from '../paths.js';

export type AgentType = 'opencode' | 'agy' | 'openai-compatible' | 'anthropic';

export interface AgentDef {
  name: string;
  type: AgentType;
  description: string;
  builtin?: boolean;
  model?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  opencodeAgent?: 'plan' | 'build';
  agyTier?: 'flash' | 'flash-lo' | 'pro';
  agyMode?: 'read-only' | 'accept-edits';
  group?: string;
  notes: string[];
  limits: { perSession?: number; perDay?: number };
  disabled?: boolean;
}

interface AgentOverride {
  notes?: string[];
  limits?: { perSession?: number; perDay?: number };
  disabled?: boolean;
  group?: string;
  model?: string;
}

interface GlobalStore {
  agents: AgentDef[];
  overrides: Record<string, AgentOverride>;
}

const BUILTINS: readonly AgentDef[] = [
  {
    name: 'opencode:plan',
    type: 'opencode',
    opencodeAgent: 'plan',
    description: 'OpenCode read-only planning & analysis',
    builtin: true,
    notes: [],
    limits: {},
  },
  {
    name: 'opencode:build',
    type: 'opencode',
    opencodeAgent: 'build',
    description: 'OpenCode coding & file editing',
    builtin: true,
    notes: [],
    limits: {},
  },
  {
    name: 'agy:flash',
    type: 'agy',
    agyTier: 'flash',
    agyMode: 'read-only',
    description: 'agy fast read-only research & review',
    builtin: true,
    notes: [],
    limits: {},
  },
  {
    name: 'agy:pro',
    type: 'agy',
    agyTier: 'pro',
    agyMode: 'read-only',
    description: 'agy deep read-only reasoning & analysis',
    builtin: true,
    notes: [],
    limits: {},
  },
  {
    name: 'agy:edit',
    type: 'agy',
    agyTier: 'flash',
    agyMode: 'accept-edits',
    description: 'agy file editing agent',
    builtin: true,
    notes: [],
    limits: {},
  },
];

const BUILTIN_NAMES = new Set(BUILTINS.map((b) => b.name));

function cloneDef(def: AgentDef): AgentDef {
  return {
    ...def,
    notes: [...(def.notes ?? [])],
    limits: { ...(def.limits ?? {}) },
  };
}

function mergeLimits(
  base: AgentDef['limits'],
  patch?: AgentDef['limits'],
): AgentDef['limits'] {
  const next: AgentDef['limits'] = { ...base };
  if (patch?.perSession !== undefined) next.perSession = patch.perSession;
  if (patch?.perDay !== undefined) next.perDay = patch.perDay;
  return next;
}

function applyOverride(def: AgentDef, ov?: AgentOverride): AgentDef {
  if (!ov) return def;
  return {
    ...def,
    notes: ov.notes ? [...def.notes, ...ov.notes] : [...def.notes],
    limits: mergeLimits(def.limits, ov.limits),
    ...(ov.disabled !== undefined ? { disabled: ov.disabled } : {}),
    ...(ov.group !== undefined ? { group: ov.group } : {}),
    ...(ov.model !== undefined ? { model: ov.model } : {}),
  };
}

function readJsonSafe<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`agenthub: warning: failed to parse ${file}: ${msg}`);
    return fallback;
  }
}

function writeJson(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function readGlobalStore(): GlobalStore {
  const raw = readJsonSafe<unknown>(agentsFile(), { agents: [], overrides: {} });
  if (Array.isArray(raw)) {
    return { agents: raw.map((d) => cloneDef(d as AgentDef)), overrides: {} };
  }
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Partial<GlobalStore>;
  return {
    agents: Array.isArray(obj.agents) ? obj.agents.map(cloneDef) : [],
    overrides:
      obj.overrides && typeof obj.overrides === 'object' && !Array.isArray(obj.overrides)
        ? obj.overrides
        : {},
  };
}

function readProjectOverrides(project?: string): Record<string, AgentOverride> {
  if (!project) return {};
  const raw = readJsonSafe<unknown>(overridesFile(project), {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, AgentOverride>;
}

/** Loads builtins, global custom agents/overrides, and optional project overrides merged. */
export function loadAgents(project?: string): AgentDef[] {
  const store = readGlobalStore();
  const projectOverrides = readProjectOverrides(project);

  const byName = new Map<string, AgentDef>();
  for (const b of BUILTINS) {
    byName.set(b.name, cloneDef(b));
  }

  for (const custom of store.agents) {
    if (BUILTIN_NAMES.has(custom.name)) continue;
    byName.set(custom.name, cloneDef(custom));
  }

  const result: AgentDef[] = [];
  for (const def of byName.values()) {
    let merged = applyOverride(def, store.overrides[def.name]);
    merged = applyOverride(merged, projectOverrides[def.name]);
    result.push(merged);
  }
  return result;
}

/** Returns a single merged agent definition by name, if registered. */
export function getAgent(name: string, project?: string): AgentDef | undefined {
  return loadAgents(project).find((a) => a.name === name);
}

function sanitizeAgentDef(def: AgentDef): AgentDef {
  const clean: AgentDef = {
    name: def.name,
    type: def.type,
    description: def.description,
    notes: [...(def.notes ?? [])],
    limits: mergeLimits({}, def.limits),
  };
  if (def.builtin !== undefined) clean.builtin = def.builtin;
  if (def.model !== undefined) clean.model = def.model;
  if (def.baseUrl !== undefined) clean.baseUrl = def.baseUrl;
  if (def.apiKeyEnv !== undefined) clean.apiKeyEnv = def.apiKeyEnv;
  if (def.opencodeAgent !== undefined) clean.opencodeAgent = def.opencodeAgent;
  if (def.agyTier !== undefined) clean.agyTier = def.agyTier;
  if (def.agyMode !== undefined) clean.agyMode = def.agyMode;
  if (def.group !== undefined) clean.group = def.group;
  if (def.disabled !== undefined) clean.disabled = def.disabled;
  return clean;
}

/** Saves an agent definition to the global agents.json file. */
export function saveAgent(def: AgentDef): void {
  const store = readGlobalStore();

  if (BUILTIN_NAMES.has(def.name)) {
    const ov: AgentOverride = {
      notes: [...(def.notes ?? [])],
      limits: mergeLimits({}, def.limits),
    };
    if (def.disabled !== undefined) ov.disabled = def.disabled;
    if (def.group !== undefined) ov.group = def.group;
    if (def.model !== undefined) ov.model = def.model;
    store.overrides[def.name] = ov;
    writeJson(agentsFile(), store);
    return;
  }

  const clean = sanitizeAgentDef(def);
  delete clean.builtin;

  const idx = store.agents.findIndex((a) => a.name === clean.name);
  if (idx >= 0) {
    store.agents[idx] = clean;
  } else {
    store.agents.push(clean);
  }
  writeJson(agentsFile(), store);
}

/** Removes a custom agent from global agents.json; refuses builtins. */
export function removeAgent(name: string): boolean {
  if (BUILTIN_NAMES.has(name)) return false;

  const store = readGlobalStore();
  const next = store.agents.filter((a) => a.name !== name);
  if (next.length === store.agents.length) return false;

  store.agents = next;
  delete store.overrides[name];
  writeJson(agentsFile(), store);
  return true;
}

/** Appends a guidance note to an agent globally or in project overrides. */
export function addNote(name: string, note: string, opts?: { project?: string }): void {
  if (!getAgent(name, opts?.project)) {
    throw new Error(`Unknown agent: ${name}`);
  }

  if (opts?.project) {
    const file = overridesFile(opts.project);
    const overrides = readProjectOverrides(opts.project);
    const prev = overrides[name] ?? {};
    overrides[name] = {
      ...prev,
      notes: [...(prev.notes ?? []), note],
    };
    writeJson(file, overrides);
    return;
  }

  const store = readGlobalStore();
  if (BUILTIN_NAMES.has(name)) {
    const prev = store.overrides[name] ?? {};
    store.overrides[name] = {
      ...prev,
      notes: [...(prev.notes ?? []), note],
    };
  } else {
    const target = store.agents.find((a) => a.name === name);
    if (!target) throw new Error(`Unknown agent: ${name}`);
    target.notes = [...(target.notes ?? []), note];
  }
  writeJson(agentsFile(), store);
}

/** Updates per-session and/or per-day limits globally or in project overrides. */
export function setLimit(
  name: string,
  limits: AgentDef['limits'],
  opts?: { project?: string },
): void {
  if (!getAgent(name, opts?.project)) {
    throw new Error(`Unknown agent: ${name}`);
  }

  if (opts?.project) {
    const file = overridesFile(opts.project);
    const overrides = readProjectOverrides(opts.project);
    const prev = overrides[name] ?? {};
    overrides[name] = {
      ...prev,
      limits: mergeLimits(prev.limits ?? {}, limits),
    };
    writeJson(file, overrides);
    return;
  }

  const store = readGlobalStore();
  if (BUILTIN_NAMES.has(name)) {
    const prev = store.overrides[name] ?? {};
    store.overrides[name] = {
      ...prev,
      limits: mergeLimits(prev.limits ?? {}, limits),
    };
  } else {
    const target = store.agents.find((a) => a.name === name);
    if (!target) throw new Error(`Unknown agent: ${name}`);
    target.limits = mergeLimits(target.limits ?? {}, limits);
  }
  writeJson(agentsFile(), store);
}
