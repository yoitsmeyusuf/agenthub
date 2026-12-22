# agenthub teams Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let agents started by `agenthub run --team` see each other's work and talk through a file-backed MCP broker, with smolagents-style shared step memory, `agenthub.team.ts` team files and depth-limited `ask_agent`.

**Architecture:** A team instance is an append-only JSONL channel per project. `agenthub mcp` is a hand-written stdio JSON-RPC MCP server whose tools read/append that channel; OpenCode gets it injected per run via `OPENCODE_CONFIG_CONTENT`, agy via a one-time global `agy mcp add`. `agenthub run --team` joins/creates an instance, prepends a team preamble to the prompt, and writes `joined`/`left`/auto-`done` events. `agenthub team ...` loads a TypeScript team file and fans out members. A `team` adapter feeds the channel into `watch`/`show`/`log`.

**Tech Stack:** existing (TypeScript ESM, Node 24, commander, ink, vitest). No new runtime dependencies; MCP JSON-RPC is hand-written (newline-delimited, as verified with OpenCode on 2026-12-22). Team files load with `import()` relying on Node 24 type stripping.

**Spec:** `docs/superpowers/specs/2026-12-22-agenthub-teams-design.md` (extends `docs/superpowers/specs/2026-12-22-agenthub-design.md`)

## Global Constraints

- All constraints of `docs/superpowers/plans/2026-12-22-agenthub.md` still hold (read-only foreign data, no keys in files/stdout, synthetic test fixtures, `AGENTHUB_*` env overrides, exit codes 0/1/2/3).
- Channel path: `<dataDir>/teams/<claudeProjectDirName(cwd)>/<teamId>.jsonl`; `teamId = <name>-<yyyymmddHHMM>` (local time); team names match `/^[a-z0-9][a-z0-9-]{0,40}$/`.
- Each channel line ≤ 16384 bytes (text fields truncated with `truncated: true`) and written with a single `appendFileSync` call (O_APPEND) so concurrent writers never interleave.
- Event text limit 4000 chars; `team_read` response ≤ 8 KB (oldest dropped first, with a `"(N older events omitted)"` line).
- Claims are advisory, default TTL 30 min; never block a write.
- `ask_agent`: default max depth 2; ad-hoc teams may call only read-only agents (`opencode:plan`, `agy:flash`, `agy:pro`, API types); write-capable agents only if in the team file's `managed`; child timeout default 5 min, max 25.
- The orchestrator's member name is `orchestrator`.
- Never modify the user's global agy config except through `agenthub setup agy` (user approved on 2026-12-22); `--remove` must undo it.
- MCP tool errors are returned as `{ content: [{type:'text', text}], isError: true }`; the server never exits on a bad call.

## Review Focus

1. Two broker processes appending at once → every line parses, none interleaved. (Task 1 test `concurrent appends stay line-atomic`.)
2. Tool call with unknown or missing `run_id` → `isError` result, server keeps serving the next request. (Task 2 test `unknown run_id is a tool error`.)
3. Member crashes without `left` → its claims stop conflicting after TTL. (Task 1 test `expired claims are ignored`.)
4. `ask_agent` beyond depth or over limit → `isError`, no child spawned. (Task 2 test `ask_agent depth and limit errors do not spawn`.)
5. User already has `OPENCODE_CONFIG_CONTENT` set → our `mcp.agenthub` entry is merged in, their keys kept. (Task 3 test `merges existing OPENCODE_CONFIG_CONTENT`.)

## File Structure

```
src/team/channel.ts      channel events, append/read, instance resolution, state reduction
src/team/preamble.ts     team preamble text for prompts
src/team/mcp.ts          MCP JSON-RPC server (tools → channel / ask_agent)
src/team/define.ts       team()/agent() helpers + TeamDef types (package export "agenthub/team")
src/team/load.ts         load agenthub.team.ts
src/commands/mcp.ts      `agenthub mcp`
src/commands/team.ts     `agenthub team run|status|tail|post|read`
src/commands/setup.ts    `agenthub setup agy [--remove]`
src/adapters/team.ts     team adapter for watch/show/log
(modify) src/run/run.ts, src/run/runners.ts, src/run/store.ts, src/commands/run.ts,
         src/model.ts, src/adapters/index.ts, src/linker.ts, src/ui/render.ts,
         src/commands/watch.ts, src/ui/WatchApp.tsx, src/cli.ts, package.json, CLAUDE.md
```

## Orchestration

- **Wave A (bootstrap, no teams yet):** Task 1 — Claude. Then Task 2 and Task 3 in parallel via `agenthub run opencode:build` (disjoint files). Claude verifies, then runs the real smoke in Task 3 Step 6.
- **Between waves:** Claude runs `agenthub setup agy` (Task 6 Step 1 implemented by Claude as a small script first if Task 6 is not done — or run `agy mcp add` directly with the exact args from Task 6).
- **Wave B (dogfood):** Tasks 4, 5, 6 as **one team** `teams-b`: `agenthub run --team teams-b --role "<task>" opencode:build ...` ×2 and `agy:edit` ×1, each told to claim its files. Claude posts as `orchestrator`, watches with `agenthub team tail`, verifies at the end.

---

### Task 1: Channel store and state

**Files:** Create `src/team/channel.ts`; Test `tests/team/channel.test.ts`

**Interfaces — Produces:**
```ts
export type TeamEventKind = 'joined' | 'left' | 'message' | 'claim' | 'release' | 'step'
  | 'interface_change' | 'done' | 'ask' | 'answer';
export interface TeamEvent { id: string; ts: number; teamId: string; runId: string; agent: string;
  kind: TeamEventKind; text?: string; to?: string; paths?: string[]; ttlMs?: number;
  n?: number; action?: string; observation?: string; filesChanged?: string[];
  symbol?: string; before?: string; after?: string; file?: string;
  summary?: string; followUps?: string[]; childRunId?: string; role?: string; auto?: boolean; truncated?: boolean; }
export interface Claim { runId: string; agent: string; path: string; since: number; expiresAt: number; note?: string }
export interface Member { runId: string; agent: string; role?: string; task?: string; joinedAt: number; leftAt?: number; status?: string; lastStep?: string; done?: string }
export interface TeamState { teamId: string; members: Member[]; claims: Claim[]; events: TeamEvent[] }
export function channelFile(cwd: string, teamId: string): string;
export function newTeamId(name: string, now?: number): string;
export function resolveTeam(cwd: string, name: string, opts: { forceNew?: boolean; teamId?: string; now?: number }): string; // teamId
export function appendEvent(cwd: string, e: Omit<TeamEvent, 'id' | 'ts'> & { ts?: number }): TeamEvent;
export function readEvents(cwd: string, teamId: string, sinceId?: string): TeamEvent[];
export function teamState(cwd: string, teamId: string, now?: number): TeamState;
export function previousDone(cwd: string, name: string, excludeTeamId: string, max?: number): string[];
export function findTeamOfRun(runId: string): { cwd: string; teamId: string } | undefined; // via runs.jsonl `team` field
export function serializeEvent(e: TeamEvent): string; // one line incl. trailing \n, ≤ 16384 bytes
```
- Event `id` = `ev_` + ts base36 + 4 random base36 chars; ids sort by time.
- `resolveTeam`: invalid name → throw `invalid team name`; `teamId` given → must exist; else latest instance of `name` in this project with activity in the last 6 h and at least one member without `left` → reuse; else create (`forceNew` always creates).
- `teamState`: members from `joined`/`left`/`step`/`done`; claims = `claim` minus later `release` by the same run, minus expired, minus those of members who `left`.
- Truncation per Global Constraints.

- [ ] **Step 1: Write failing tests:** `newTeamId('adapters', fixed)` → `adapters-202612221930`; `resolveTeam` reuses an active instance and creates a new one after all members left or with `forceNew`; `invalid team name` for `Bad Name`; `concurrent appends stay line-atomic`: spawn two `node` child processes that each append 200 lines of ~3500 bytes to the same file with `appendFileSync` exactly as `appendEvent` does (shared helper `serializeEvent` exported from channel.ts and inlined into the child script as JSON) → reading back yields 400 parseable lines; `expired claims are ignored`: claim with ttl 10 at `now`, `teamState(now+11)` has no claims; release removes a claim; text of 5000 chars → stored 4000 + `truncated: true`; `previousDone` returns `done` summaries of the older instance only.
- [ ] **Step 2: Run** `npx vitest run tests/team/channel.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npx tsc --noEmit` clean.
- [ ] **Step 5: Commit** `feat(team): channel store and state`

### Task 2: MCP broker (`agenthub mcp`)

**Files:** Create `src/team/mcp.ts`, `src/commands/mcp.ts`; Test `tests/team/mcp.test.ts`

**Interfaces:**
- Consumes Task 1; `runAgent` from `src/run/run.ts`; `getAgent` from registry; `readRuns` from store.
- Produces:
  ```ts
  export interface BrokerDeps { now?: () => number; runAgent?: typeof import('../run/run.js').runAgent; env?: NodeJS.ProcessEnv }
  export function handleRequest(msg: unknown, deps?: BrokerDeps): Promise<object | undefined>; // JSON-RPC response or undefined for notifications
  export function serveStdio(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, deps?: BrokerDeps): void;
  export function registerMcpCommand(program: import('commander').Command): void;
  ```
- JSON-RPC: `initialize` → `{protocolVersion: <client's or '2025-06-18'>, capabilities:{tools:{}}, serverInfo:{name:'agenthub', version}}`; `tools/list`; `tools/call`; `ping` → `{}`; unknown method with id → error `-32601`; notifications ignored.
- Tools exactly as spec §5.2 (`team_read`, `team_post`, `team_claim`, `team_release`, `team_step`, `team_interface_change`, `team_done`, `ask_agent`), each with a JSON Schema; `run_id` required unless `AGENTHUB_RUN_ID` is in env. `run_id` → `findTeamOfRun`; not found → `isError` `unknown run_id "<id>" (not started with agenthub run --team)`.
- `team_read` keeps a per-process cursor per run_id; returns text: members table, active claims, events since cursor (excluding the caller's own), formatted one per line `HH:MM agent kind: text`, ≤ 8 KB.
- `team_claim` returns conflicting active claims of other members (text) or `ok`.
- `ask_agent(run_id, agent, task, additional_args?)`: caller depth from its run record (`depth ?? 0`); `depth+1 > maxDepth` → error `max depth <n> reached`; permission per Global Constraints (team file `managed` list stored on the run record as `managed?: string[]`); writes `ask` event, calls `runAgent({agent, task: task + (additional_args ? '\n\nadditional_args:\n' + JSON.stringify(additional_args, null, 2) : ''), cwd, team: teamId, parentRun: run_id, depth: depth+1, timeoutMs})`; exit 3 → `isError` with the limit message; writes `answer` event with `childRunId`; returns output text. If the call takes longer than `AGENTHUB_ASK_SYNC_MS` (default 110000) the tool returns `{"pending":true,"child_run_id":...}` text and the answer arrives later as an `answer` event.

- [ ] **Step 1: Write failing tests** (in-process via `handleRequest`, temp dirs, fake `runAgent`): initialize/tools-list shape (8 tool names); `unknown run_id is a tool error` and a following valid call still succeeds; post→read by another member shows the message, not to the poster; claim conflict text names the other agent and path; `ask_agent depth and limit errors do not spawn` (fake runAgent never called for depth 2→3; exit 3 → isError containing `limit reached`); ad-hoc team cannot ask `opencode:build`; `serveStdio` round-trip with two newline-delimited requests on a PassThrough.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS, tsc clean.
- [ ] **Step 5: Commit** `feat(team): MCP broker`

### Task 3: `agenthub run --team` integration

**Files:** Modify `src/run/run.ts`, `src/run/runners.ts`, `src/run/store.ts`, `src/commands/run.ts`; Create `src/team/preamble.ts`; Test `tests/team/run-team.test.ts`

**Interfaces:**
- `RunOptions` gains `team?: string; teamNew?: boolean; teamId?: string; role?: string; parentRun?: string; depth?: number; managed?: string[]`.
- `RunRecord` gains `team?: string /* teamId */; depth?: number; parentRun?: string; managed?: string[]`.
- `export function buildPreamble(state: TeamState, me: { runId: string; agent: string; role?: string }, opts: { previous: string[]; managed: { name: string; description: string }[]; hasTools: boolean }): string` — sections in this order: `## Ekip: <teamId>` + your run_id/agent/role; `### Üyeler`; `### Aktif sahiplenmeler`; `### Son mesajlar` (last 20); `### Üyelerin son adımları`; `### Geçen sefer` (previous, if any); `### Çağırabileceğin ajanlar (ask_agent)`; `### Ekip kuralları` (spec §5.3 rules; when `hasTools` false: "Araçların yok; yalnızca bu bilgiyi kullan."). Always ends with `---` then the task.
- Flags: `--team <name>`, `--team-new`, `--team-id <id>`, `--role <text>`, `--parent-run <runId>`, `--depth <n>`.
- Behavior with a team: resolve team; `parentClaudeSession`/`parentLink` inherited from the `--parent-run` record when given; append `joined` (role, task summary); prompt = preamble + task; OpenCode child env: `AGENTHUB_RUN_ID=<runId>` and `OPENCODE_CONFIG_CONTENT` = existing JSON (if parseable) deep-merged with `{"mcp":{"agenthub":{"type":"local","command":[process.execPath, <cli.js path>, "mcp"],"environment":{"AGENTHUB_RUN_ID":"<runId>"}}}}`; agy: if `agy mcp list` output lacks `agenthub` → stderr warning `agy: agenthub MCP not registered; run 'agenthub setup agy'` and `hasTools=false`; API agents `hasTools=false`. After the child exits: if no `done` event from this run → append `done` with `auto: true`, summary = first 1000 chars of output; release this run's claims; append `left` with status. If messages with `to` = `orchestrator` exist from this team since the run started → footer adds ` · <N> mesaj orchestrator'a (agenthub team read <teamId>)`.
- Background (`--bg`) passes all team flags through.

- [ ] **Step 1: Write failing tests** (fake spawn): `merges existing OPENCODE_CONFIG_CONTENT` (user's `{"theme":"x"}` kept, `mcp.agenthub.command[2] === 'mcp'`); prompt passed to opencode starts with `## Ekip:` and contains the run id and ends with the task; channel has `joined`, auto `done` (`auto:true`), `left` in that order; claims of the run released after exit; `--parent-run` copies `parentClaudeSession` and `depth` is recorded; orchestrator footer appears when such a message exists; agy without registration → warning on stderr and preamble contains `Araçların yok`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** whole suite → PASS, tsc clean.
- [ ] **Step 5: Wire** `registerMcpCommand` in `src/cli.ts` (Claude), build, `npm link`.
- [ ] **Step 6: Real smoke (Claude):** two parallel `agenthub run --team smoke opencode:plan "Call team_read, post a one-line greeting with team_post, call team_read again, then reply with what the other member said."` → each output mentions the other's greeting; `agenthub team` channel file has 2 `message` events.
- [ ] **Step 7: Commit** `feat(team): agenthub run --team with preamble and OpenCode MCP injection`

### Task 4: Team files and `agenthub team` commands

**Files:** Create `src/team/define.ts`, `src/team/load.ts`, `src/commands/team.ts`; Modify `package.json` (`"exports": {".": "./dist/cli.js", "./team": "./dist/team/define.js"}`); Test `tests/team/team-cmd.test.ts`

**Interfaces:**
```ts
export interface TeamMemberDef { agent: string; role?: string; task: string; files?: string[]; readOnly?: boolean; timeoutMinutes?: number }
export interface TeamDef { name: string; description?: string; maxDepth?: number; managed?: string[]; members: TeamMemberDef[] }
export function team(d: TeamDef): TeamDef;                       // validates, returns d
export function agent(name: string, o: Omit<TeamMemberDef, 'agent'>): TeamMemberDef;
export function loadTeamFile(path: string): Promise<TeamDef>;    // import(pathToFileURL), default export; accepts plain object
```
- `agenthub team run [file=agenthub.team.ts] [--bg]`: `resolveTeam(forceNew)`; for each member spawn `agenthub run <agent> --team-id <id> --role <role> [--read-only] [--file ...] "<task>"` in parallel (child processes, not in-process, so each gets its own MCP); `managed`/`maxDepth` stored on each run record; exit-3 members skipped and listed; waits for all; prints summary: per member status + `done` summary, conflicts (paths claimed by >1 member), follow-ups, orchestrator messages. Exit 0 if all succeeded, 1 otherwise. `--bg`: prints teamId, returns.
- `agenthub team status <teamId|name>` (name → latest instance), `agenthub team tail <teamId|name>` (follows channel, one line per event), `agenthub team post <teamId> "<text>" [--to <agent>]` (as `orchestrator`, runId `orchestrator`), `agenthub team read <teamId> [--all]` (events addressed to orchestrator or all; `--all` everything).
- `findTeamOfRun('orchestrator')` is not used; post/read take the teamId directly.

- [ ] **Step 1: Write failing tests** (temp project dir with an `agenthub.team.ts` using plain-object default export; fake spawn injected via exported `runTeam(def, cwd, deps)`): loads TS file; spawns one child per member with exact argv; limit-skipped member listed; conflicts listed when two members claimed the same path; `team post` writes `message` from `orchestrator`; `team read` shows only messages to orchestrator/all.
- [ ] **Step 2–4:** fail → implement → pass.
- [ ] **Step 5: Commit** `feat(team): team files and team commands`

### Task 5: Visibility (adapter, watch, show/log)

**Files:** Create `src/adapters/team.ts`; Modify `src/model.ts` (add `'team'` to `Source`, `'team_msg'` to `EventKind`), `src/adapters/index.ts`, `src/linker.ts`, `src/ui/render.ts`, `src/commands/watch.ts`, `src/ui/WatchApp.tsx`; Test `tests/adapters/team.test.ts`, extend `tests/ui/render.test.ts`, `tests/ui/watch.test.ts`

- Team adapter: one Session per instance `team:<teamId>` (title = name + member count, project = cwd from records); events = channel events as `team_msg` with `actor` = agent and summary per kind: `message` → `→ <to|all>: <text>`, `claim` → `⚑ <paths>`, `release` → `⚐ <paths>`, `step` → `· <action>`, `interface_change` → `⇄ <symbol> (<file>)`, `done` → `✓ <summary>`, `ask`/`answer` → `? <agent>`/`↩ <agent>`; `watch` tails channel files under `teams/<projectDir>/`.
- Linker: member run sessions (`api:<runId>` with `team`) become children of `team:<teamId>`; the team node becomes a child of the Claude session of its first member (exact via `parentClaudeSession`); `ask_agent` child runs (with `parentRun`) under the parent run node.
- Colors: team = cyan; render `team_msg` lines with the agent name colored by its source.
- Watch: team events shown as `HH:MM <agent> <summary>`; key `t` toggles "team events only"; hint line updated.

- [ ] **Step 1: Write failing tests:** adapter maps the 7 kinds to the exact summaries above; linker nests team → members → ask child; render shows `⚑ src/x.ts`; watch plain prints `opencode:build → all: hello` within 3 s of an appended channel line.
- [ ] **Step 2–4:** fail → implement → pass.
- [ ] **Step 5: Commit** `feat(team): team visibility in watch/show/log`

### Task 6: `agenthub setup agy` and docs

**Files:** Create `src/commands/setup.ts`; Modify `src/cli.ts`, `CLAUDE.md`; Test `tests/commands/setup.test.ts`

- `agenthub setup agy`: prints what it will run, then runs `agy mcp add agenthub -- <process.execPath> <abs dist/cli.js> mcp` (argv array, no shell); if `agy mcp list` already shows `agenthub` → prints `already registered` and exits 0. `--remove` → `agy mcp remove agenthub`. `--dry-run` prints only. Missing `agy` → exit 2.
- `CLAUDE.md` section 0 gains a "Ekipler" subsection: when to use `--team` (2+ agents on related files), `agenthub team run` with an example team file, `agenthub team post/read` as orchestrator, the rule that the orchestrator checks `team read` after each wave and resolves conflicts.

- [ ] **Step 1: Write failing tests** (fake spawn): exact argv for add/remove; already-registered short-circuit; dry-run executes nothing.
- [ ] **Step 2–4:** fail → implement → pass.
- [ ] **Step 5: Commit** `feat(team): agy setup command and orchestration docs`
