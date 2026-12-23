import { TEAM_NAME_RE } from './channel.js';

export interface TeamMemberDef {
  agent: string;
  role?: string;
  task: string;
  files?: string[];
  readOnly?: boolean;
  timeoutMinutes?: number;
}

export interface TeamDef {
  name: string;
  description?: string;
  maxDepth?: number;
  managed?: string[];
  members: TeamMemberDef[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateMember(value: unknown, index: number): asserts value is TeamMemberDef {
  const where = `team member ${index + 1}`;
  if (!isRecord(value)) throw new Error(`${where} must be an object`);
  if (typeof value.agent !== 'string' || !value.agent.trim()) throw new Error(`${where}.agent must be a non-empty string`);
  if (typeof value.task !== 'string' || !value.task.trim()) throw new Error(`${where}.task must be a non-empty string`);
  if (value.role !== undefined && typeof value.role !== 'string') throw new Error(`${where}.role must be a string`);
  if (value.files !== undefined && (!Array.isArray(value.files) || value.files.some((file) => typeof file !== 'string'))) {
    throw new Error(`${where}.files must be an array of strings`);
  }
  if (value.readOnly !== undefined && typeof value.readOnly !== 'boolean') throw new Error(`${where}.readOnly must be a boolean`);
  if (value.timeoutMinutes !== undefined && (!Number.isInteger(value.timeoutMinutes) || (value.timeoutMinutes as number) < 1 || (value.timeoutMinutes as number) > 25)) {
    throw new Error(`${where}.timeoutMinutes must be an integer from 1 to 25`);
  }
}

/** Validate a team definition and return the original object for convenient composition. */
export function team(d: TeamDef): TeamDef {
  if (!isRecord(d)) throw new Error('team definition must be an object');
  if (typeof d.name !== 'string' || !TEAM_NAME_RE.test(d.name)) {
    throw new Error('invalid team name (use a-z, 0-9, -; 1–41 characters)');
  }
  if (d.description !== undefined && typeof d.description !== 'string') throw new Error('team description must be a string');
  if (d.maxDepth !== undefined && (!Number.isInteger(d.maxDepth) || d.maxDepth < 0 || d.maxDepth > 10)) {
    throw new Error('maxDepth must be an integer from 0 to 10');
  }
  if (d.managed !== undefined && (!Array.isArray(d.managed) || d.managed.some((name) => typeof name !== 'string' || !name.trim()))) {
    throw new Error('managed must be an array of non-empty agent names');
  }
  if (!Array.isArray(d.members) || d.members.length === 0) throw new Error('team members must be a non-empty array');
  d.members.forEach(validateMember);
  return d;
}

export function agent(name: string, o: Omit<TeamMemberDef, 'agent'>): TeamMemberDef {
  const member = { ...o, agent: name };
  validateMember(member, 0);
  return member;
}
