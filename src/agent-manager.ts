/**
 * agent-manager.ts — Tracks agents, background execution, resume support.
 *
 * There are two independent concurrency pools, never one:
 *
 * - Background (`maxConcurrent`, default 10) bounds detached agents.
 * - Foreground (`maxConcurrentForeground`, default 0 = unlimited) bounds
 *   agents a caller is blocking on inline — `spawnAndWait`.
 *
 * Independent by design: a foreground agent blocks the parent anyway, so
 * charging it to the background pool would let a saturated pool starve the main
 * session of work it could have done itself. Excess agents in either pool are
 * queued and auto-started as slots free up. Nested children take no slot in
 * either — see `occupiesPoolSlot` / `occupiesForegroundSlot`.
 *
 * Nested children are bounded by `maxConcurrentNested` instead, which refuses
 * rather than queues — see `spawn`.
 */

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { worktreeLost } from "./agent-record-entry.js";
import { type RunResult, resumeAgent, runAgent, type ToolActivity } from "./agent-runner.js";
import { getAgentConfig } from "./agent-types.js";
import { ChildConfirmationBridge } from "./child-confirmation.js";
import { assignHandle, handleBase } from "./mention.js";
import { describeModel } from "./model-resolver.js";
import {
  classifyProviderFailure,
  fallbackKeyFor,
  isRoutingEnabled,
  type ModelRef,
  modelForSubagent,
  modelKey,
  type ProviderPoolSettings,
  poolMembersFor,
  recordUnavailableModel,
  routingBlockReason,
  type SubagentRoutingState,
  thinkingForSubagent,
} from "./model-routing.js";
import type { TeamPolicy } from "./settings.js";
import type {
  AgentInvocation,
  AgentRecord,
  AgentTombstone,
  IsolationMode,
  MentionResolution,
  Pool,
  ProviderAttemptOutcome,
  ProviderRouteRecord,
  SubagentType,
  ThinkingLevel,
} from "./types.js";
import { addUsage, type LifetimeUsage, type MessageUsageDelta } from "./usage.js";
import type { CompiledSchema } from "./workflow/json-schema.js";
import { cleanupWorktree, createWorktree, isWorktreeIsolationEnabled, pruneWorktrees, removeWorktree, } from "./worktree.js";
import { loadWorktreeSetup, prepareWorktree, worktreeSetupFor } from "./worktree-setup.js";

export type OnAgentComplete = (record: AgentRecord) => void;
export type OnAgentStart = (record: AgentRecord) => void;
/**
 * Fired by `steer()` once a message is delivered or queued. Every steer path
 * goes through it except the steer tools (`steer_subagent` in index.ts, and its
 * nested twin in nested-tools.ts), which await the session directly.
 */
export type OnAgentSteered = (record: AgentRecord, message: string) => void;
export type OnAgentCompact = (record: AgentRecord, info: CompactionInfo) => void;
/**
 * Fired once per assistant `message_end`, for EVERY agent this manager owns —
 * top-level and nested alike, spawns and resumes. The one place where each
 * message is seen exactly once: `AgentRecord.lifetimeUsage` is deliberately
 * double-booked into ancestors (see `nested-tools.ts`) so a hidden child's spend
 * shows up on the record a human can see, which makes those records useless as
 * a basis for anything that must not count a message twice — parent-session
 * accounting above all. (`AgentRecord.ownUsage` is the per-record figure that
 * is not double-booked.)
 */
export type OnAgentUsage = (record: AgentRecord, usage: LifetimeUsage, observed: MessageUsageDelta) => void;
export type CompactionInfo = { reason: "manual" | "threshold" | "overflow"; tokensBefore: number };

/**
 * The session-scoped reviewer/shared model route, handed to the manager once per session.
 *
 * The state object is shared by reference and mutated in place: a fallback
 * failure during one spawn has to stop the NEXT dispatch too, which only works
 * if every reader sees the same latch.
 */
export interface SubagentRouting {
  state: SubagentRoutingState;
  /** The catalog for a spawn's context, read when that spawn actually starts. */
  catalogFor(ctx: ExtensionContext): readonly ModelRef[];
  /**
   * Fired once when the route latches, with the same reason every later
   * dispatch will get. The manager owns no UI: without this the status line
   * would keep advertising a model that can no longer run.
   */
  onLatch?(reason: string): void;
}

/** The models one logical task may run on: the route, and its one approved retry. */
interface RoutedModels {
  model: Model<any>;
  /**
   * The configured retry leg, resolved only IF a provider failure actually
   * happens. Absent when `fallbackModel` is off (or names the routed model
   * itself). Deliberately not resolved up front: a leg missing from this
   * session's scope must not refuse a healthy dispatch.
   */
  fallbackKey?: string;
  /** Set only when this dispatch's routed provider is the pool's anchored seat. */
  pool?: ProviderPoolSettings;
  /**
   * Attempt ledger attached to the record when this dispatch is pooled. Shared
   * by reference with the running route so every attempt lands where the
   * finished record can report it.
   */
  ledger?: ProviderRouteRecord;
}

/**
 * Default max concurrent background agents.
 *
 * Raised from 4 when top-level spawns started defaulting to background
 * (`backgroundByDefault`): foreground agents bypass this pool entirely, so
 * while foreground was the default a fan-out of six ran six. With background
 * as the default every top-level agent takes a slot, and a limit of 4 would
 * have silently queued the tail of exactly the parallel fan-outs the `Agent`
 * tool description tells the model to send.
 */
const DEFAULT_MAX_CONCURRENT = 10;

/**
 * Default max concurrent foreground (blocking) agents — `0` = unlimited, the
 * extension's existing convention for "no ceiling" (`defaultMaxTurns`).
 *
 * Off by default because nothing here ever bounded foreground work, and pi
 * dispatches a message's tool calls through `Promise.all`, so an unqualified
 * fan-out of blocking `Agent` calls has always run all at once. Users who want
 * it bounded — chiefly local models, where parallel agents thrash the prompt
 * cache (#253) — opt in; everyone else keeps today's behaviour exactly.
 */
const DEFAULT_MAX_CONCURRENT_FOREGROUND = 0;

/**
 * Default cap on running nested children. Added to a full background pool
 * (`DEFAULT_MAX_CONCURRENT`) it gives 20, Claude Code's default for
 * `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`.
 */
const DEFAULT_MAX_CONCURRENT_NESTED = 10;

/**
 * How many evicted agents stay addressable by name. Only a bound on memory —
 * a session that spawns hundreds of agents shouldn't retain every one — and
 * far above the handful anyone keeps in their head.
 */
const MAX_TOMBSTONES = 100;

/**
 * Whether this path names an existing regular file. A checkpoint records where a
 * child's transcript was, not that it survived; a path that no longer exists is
 * skipped rather than adopted into a name nothing can reopen.
 */
function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Validate a caller-supplied SpawnOptions.cwd. `undefined`/`null` mean "unset"
 * (parent cwd). Anything else must be an absolute path to an existing
 * directory — curated errors instead of TypeErrors from path/fs internals
 * (RPC callers send arbitrary JSON: null, numbers, file paths).
 */
function assertValidSpawnCwd(cwd: unknown): asserts cwd is string | undefined | null {
  if (cwd == null) return;
  if (typeof cwd !== "string" || !isAbsolute(cwd)) {
    throw new Error(`SpawnOptions.cwd must be an absolute path: "${String(cwd)}"`);
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(cwd).isDirectory();
  } catch {
    throw new Error(`SpawnOptions.cwd does not exist: "${cwd}"`);
  }
  if (!isDirectory) {
    throw new Error(`SpawnOptions.cwd is not a directory: "${cwd}"`);
  }
}

/**
 * Whether a record occupies one of the `maxConcurrent` background slots.
 * Nested children don't: their parent already holds a slot, so counting (and
 * therefore queueing) them would deadlock a parent that waits on its own child.
 *
 * How WIDE nesting goes is bounded by `maxConcurrentNested` — see `spawn`.
 */
function occupiesPoolSlot(
  record: Pick<AgentRecord, "isBackground" | "parentAgentId" | "workflowId">,
): boolean {
  return !!record.isBackground && isTopLevelAgent(record);
}

/**
 * Whether a record is one of the session's own agents, rather than something
 * another agent or a workflow owns.
 *
 * The single definition behind the user-facing surfaces — the widget, `@handle`
 * resolution, and the completion events and session entries. An owned child
 * reports through its owner, so surfacing it separately would double-count the
 * same work in the places a person reads. FleetView and `/agents → Running
 * agents` are the exceptions: they list Agent-tool children under their parent
 * (`agentTree`), with no rolled-up figures to double-count.
 */
export function isTopLevelAgent(
  record: Pick<AgentRecord, "parentAgentId" | "workflowId">,
): boolean {
  return record.parentAgentId === undefined && record.workflowId === undefined;
}

/**
 * Whether a record occupies one of the `maxConcurrentForeground` slots.
 *
 * Keyed on `blocking` — a caller awaiting this record inline — rather than on
 * `isBackground === false`, because `spawn()` is also the funnel for DETACHED
 * starts (cross-extension RPC, `@handle` mentions, the registry) that may pass
 * `isBackground: false` and are documented to run immediately regardless. Those
 * block nobody, so bounding them buys nothing and would park a record with no
 * one waiting to release it.
 *
 * Nested children are excluded for the same reason as `occupiesPoolSlot`, and
 * more sharply: their parent is blocked *awaiting them*, so queueing a child
 * behind its own parent is a guaranteed deadlock rather than a possible one.
 * Enforced here rather than at the call site so no caller can reintroduce it.
 *
 * A workflow's children go out through `spawnAndWait` and so are `blocking`
 * too, and are excluded on the same `isTopLevelAgent` test as the background
 * pool: the run already caps how many of its agents run at once, and charging
 * them here as well would let one fan-out queue behind a limit meant for the
 * session's own work.
 *
 * Like the background pool this bounds width at the top level only — a parent's
 * own fan-out is limited by nothing but its turn budget.
 */
function occupiesForegroundSlot(
  record: Pick<AgentRecord, "blocking" | "parentAgentId" | "workflowId">,
): boolean {
  return !!record.blocking && isTopLevelAgent(record);
}

interface SpawnArgs {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  type: SubagentType;
  prompt: string;
  options: SpawnOptions;
}

interface SpawnOptions {
  description: string;
  /**
   * Optional memorable name for this instance, becoming a second handle
   * (`@auth-audit`) alongside the type-derived one. Slugged, not validated —
   * anything unusable degrades via `handleBase` rather than failing the spawn.
   */
  name?: string;
  /**
   * Reopen this pi session file instead of starting a fresh conversation, so a
   * mention of an evicted agent continues where it left off. The agent's
   * definition is still resolved from its type, so the continuation runs under
   * the type's CURRENT config.
   */
  resumeSessionFile?: string;
  /**
   * Take an evicted agent's names back verbatim instead of allocating fresh
   * ones, so a resumed conversation keeps the handle the user just typed —
   * `handleBase(type)` cannot reproduce a numbered `explore-2`. Safe without an
   * `assignHandle` pass because tombstoned names are excluded from allocation
   * (`takenHandles`), so nothing live can be holding them.
   *
   * Internal capability, like `resumeSessionFile`: a forged handle would
   * duplicate a live agent's name and make `resolveMention` ambiguous, so
   * `spawnTopLevel` strips it from anything a caller sends.
   *
   * `id` keeps the evicted agent's id too, so the id the model already holds
   * names the reopened conversation (`Agent({ resume })`, a workflow's
   * `resume`). A name is taken back only while nothing else holds it — see
   * `reclaimable`.
   */
  reclaim?: { id?: string; handle?: string; alias?: string };
  model?: Model<any>;
  /**
   * The model spelling a CALLER explicitly asked for (`Agent({ model })`,
   * `agent({ model })`, a scheduled job's model, an RPC `options.model`).
   *
   * Recorded separately from the resolved `model` because a resolved model
   * cannot say who chose it: shared routing overrides a parent-inherited or
   * agent-frontmatter model silently, but refuses to silently discard a model a
   * caller named. Only callers set this.
   */
  modelOverride?: string;
  maxTurns?: number;
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: ThinkingLevel;
  /** Caller-supplied thinking level; routed sessions reject conflicts. */
  thinkingOverride?: ThinkingLevel;
  isBackground?: boolean;
  /**
   * Skip whichever pool's queue check applies to this spawn — start immediately
   * even if the configured concurrency limit would otherwise queue it. The slot
   * is still COUNTED once the run starts, so a bypassing spawn transiently
   * exceeds the limit rather than being invisible to it.
   *
   * Used by the scheduler, so a fired job can't be deferred past its trigger
   * window, and by the `/agents` agent-file generator, which has no way to
   * cancel a wait (see its call site).
   */
  bypassQueue?: boolean;
  /**
   * A caller is awaiting this record inline (`spawnAndWait`) — what
   * `maxConcurrentForeground` bounds. Set only by `spawnAndWait`; stripped from
   * caller-supplied options by `spawnTopLevel`, since a forged `blocking` would
   * defer a detached start behind a queue its caller cannot see or release.
   */
  blocking?: boolean;
  /**
   * The workflow run this child belongs to, when a workflow spawned it.
   *
   * Ownership, not decoration. A workflow's children are the workflow's — they
   * report through its card, its notification and its dialog, so they are
   * filtered out of every top-level surface exactly as nested children are, and
   * they take no `maxConcurrent` slot: the run has its own concurrency cap, and
   * counting them twice would let one workflow starve the whole session.
   */
  workflowId?: string;
  /**
   * Make the child report through a `StructuredOutput` tool built from this
   * compiled schema. Set only by the workflow host, for `agent({ schema })`.
   */
  structuredOutput?: CompiledSchema;
  /**
   * Tools denied to this spawn on top of the agent definition's own list. Set
   * only by the workflow host, for `agent({ disallowedTools })`.
   */
  disallowedTools?: string[];
  /** Isolation mode — "worktree" creates a temp git worktree for the agent. */
  isolation?: IsolationMode;
  /**
   * Working directory for the agent (absolute path). Default: parent session
   * cwd. The agent's tools operate here, but .pi config (extensions, skills,
   * settings, memory) still loads from the parent session's project — the
   * target directory's `.pi` extensions never execute. With isolation:
   * "worktree", the worktree is created FROM this directory and the result
   * branch lands in that repo.
   */
  cwd?: string;
  /**
   * Last chance to look at an isolated agent's worktree, awaited immediately
   * before it is committed to a branch and removed.
   *
   * Exists because that removal happens inside the settle path, before
   * `spawnAndWait` resolves: by the time a caller has the finished record, the
   * directory the child actually wrote in is gone. Anything that must inspect
   * or verify that tree — a workflow `gate` is the motivating case — has to run
   * here or it silently inspects the main tree instead.
   *
   * Fires only on the normal settle path, and only when a worktree was created.
   * Not on the error path and not on the stop-during-copy guard: those are
   * already failing, and delaying cleanup there would leak a copy for no gain.
   * A rejection is swallowed — the hook can never keep the worktree alive.
   */
  onBeforeWorktreeCleanup?: (worktreePath: string) => Promise<void>;
  /** Resolved invocation snapshot captured for UI display. */
  invocation?: AgentInvocation;
  /** Parent abort signal — when aborted, the subagent is also stopped. */
  signal?: AbortSignal;
  /**
   * Called synchronously once the record is in the map and its promise is set,
   * before `onSessionCreated` fires — where callers attach the output file.
   *
   * Carried on the options rather than parked on the manager for the duration
   * of a spawn: with a foreground queue, `startAgent` can run at drain time,
   * long after any such field would have been restored, and the callback would
   * silently never fire (or fire into an unrelated caller's closure).
   */
  onSpawned?: (id: string) => void;
  /**
   * Called synchronously when the spawn is queued instead of started, with how
   * many entries in its own pool are ahead of it. The foreground UI uses it to
   * say so while it waits; nothing else needs it.
   */
  onQueued?: (id: string, ahead: number) => void;
  /** Called on tool start/end with activity info (for streaming progress to UI). */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Called on streaming text deltas from the assistant response. */
  onTextDelta?: (delta: string, fullText: string) => void;
  /** Called when the agent session is created (for accessing session stats). */
  onSessionCreated?: (session: AgentSession) => void;
  /** Called at the end of each agentic turn with the cumulative count. */
  onTurnEnd?: (turnCount: number) => void;
  /** Called once per assistant message_end with that message's usage delta. */
  onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
  /** Called when the session successfully compacts. */
  onCompaction?: (info: CompactionInfo) => void;
  /** Nesting depth: top-level subagent = 1. */
  depth?: number;
  /** Parent agent ID for ownership-scoped nested controls. */
  parentAgentId?: string;
  /** Effective inherited nesting cap for this branch. */
  maxSubagentDepth?: number;
  /** Config-discovery root inherited by nested launches when it differs from the working directory. */
  configCwd?: string;
  /** Root session id, inherited by nested launches so transcripts stay grouped. */
  rootSessionId?: string;
}

interface ResumeOptions {
  /**
   * Run the resumed turn detached in the background: return immediately with
   * the record still "running" (or "queued" at the concurrency limit) and
   * notify on completion via onComplete, exactly like a background spawn.
   * Default (false/undefined) runs the resume inline and returns the settled
   * record — the historical behavior.
   */
  isBackground?: boolean;
  /**
   * Explicit turn limit for the resumed run: this, else the limit the agent
   * was spawned with, else its type's own `max_turns`, else the default —
   * counted afresh from the resume prompt (#368).
   */
  maxTurns?: number;
  /** Called at the end of each resumed turn with the count since the resume. */
  onTurnEnd?: (turnCount: number) => void;
  /** Called on tool start/end with activity info (for streaming progress to UI). */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Called once per assistant message_end with that message's usage delta. */
  onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
  /** Called when the session successfully compacts. */
  onCompaction?: (info: CompactionInfo) => void;
  /**
   * Background resume only: called synchronously when the run actually starts —
   * immediately, or later from drainQueue. Callers wire per-run side effects
   * (output-file streaming) here rather than at the call site, so a resume that
   * is stopped while still queued never leaves a subscription behind: `abort()`
   * drops a queued record without reaching `settle()`, which is what would have
   * torn that subscription down.
   */
  onStarted?: () => void;
}

/** Best-effort ceiling on one child's shutdown handlers, so teardown can't strand a quit. */
const CHILD_SHUTDOWN_TIMEOUT_MS = 3_000;

/**
 * Close the extension lifecycle `runAgent` opened with `bindExtensions`, then dispose.
 *
 * `AgentSession.dispose()` only calls `ExtensionRunner.invalidate()` — pi emits the event
 * itself in `AgentSessionRuntime.dispose()` beforehand, and this is the one place that binds
 * extensions onto a session without going through that path. Without the emit, everything an
 * extension armed in `session_start` leaks once per spawn, and its next tick throws
 * `assertActive()` from a bare timer callback — an uncaughtException that kills pi (#242).
 */
async function shutdownChildSession(
  session: AgentSession | undefined,
  release?: () => void,
): Promise<void> {
  try {
    const runner = session?.extensionRunner;
    // Optional all the way down: on a pi without the getter, or a stubbed session from a
    // partial `onSessionCreated`, skip the emit — the same degrade as before this fix.
    if (runner?.hasHandlers?.("session_shutdown")) {
      // Raced, not awaited outright. `emit` runs every handler serially with no timeout of
      // its own, and dispose() is reached from pi's own `session_shutdown` with the TUI
      // already torn down — one hung handler would leave a dead terminal.
      await Promise.race([
        runner.emit({ type: "session_shutdown", reason: "quit" }),
        new Promise<void>(resolve => setTimeout(resolve, CHILD_SHUTDOWN_TIMEOUT_MS).unref()),
      ]);
    }
  } catch { /* a partial session must degrade, not take the teardown down with it */ }
  // Always, even on timeout: disposal is what this function ultimately exists to do.
  try { session?.dispose?.(); } catch { /* ignore */ }
  // Release THIS owner after disposal, so a listener can still resolve the session
  // while its handlers run. The owner token decides whether it is the last claim on
  // the id: a reopened run shares the id and must not be unregistered early, and a
  // release that already happened must not decrement the replacement.
  try { release?.(); } catch { /* never throw from teardown */ }
}

/** A team-budget refusal: the dispatch never starts; the record keeps the reason. */
export class TeamRefusal extends Error {}

export class AgentManager {
  private agents = new Map<string, AgentRecord>();
  private cleanupInterval: ReturnType<typeof setInterval>;
  private onComplete?: OnAgentComplete;
  private onStart?: OnAgentStart;
  private onCompact?: OnAgentCompact;
  private onUsage?: OnAgentUsage;
  private onSteered?: OnAgentSteered;
  private maxConcurrent: number;
  private maxConcurrentForeground = DEFAULT_MAX_CONCURRENT_FOREGROUND;
  /** Fire-and-forget evictions still running; dispose() waits for them so no bus
   *  emit lands after the extension was invalidated (the SDK throws then). */
  private pendingShutdowns = new Set<Promise<void>>();
  private maxConcurrentNested = DEFAULT_MAX_CONCURRENT_NESTED;
  /** `fallbackModel` setting; undefined keeps the historical retry leg. */
  private fallbackModel: string | undefined;
  /**
   * `teamPolicy` setting; `false` is unbounded. Totals below are per team root
   * and live in memory only — they reset on restart (documented).
   */
  private teamPolicy: TeamPolicy | false = false;
  /** Settled tokens and wall ms per team root (top-level id, or `wf:<workflowId>`). */
  private teamUsage = new Map<string, { tokens: number; ms: number }>();
  /** Soft-threshold crossings already reported, per team root and step. */
  private teamWarned = new Map<string, Set<string>>();
  /** Team roots that settled a run with no usage reported; blocks further dispatch under a token cap. */
  private usageUnknown = new Set<string>();
  /** Retry legs still allowed per team root (shared by pool rotation and the declared leg). */
  private retryBudget = new Map<string, number>();
  /** `providerPool` setting; `false` keeps one provider per dispatch. */
  private providerPool: ProviderPoolSettings | false = false;
  /** Round-robin cursor: advances once per pooled dispatch, never per attempt. */
  /** Base repos worktrees were created from — so dispose() can prune them all,
   *  not just the parent repo (caller-supplied cwd can target other repos). */
  private worktreeRepos = new Set<string>();

  /**
   * Startup phases, keyed by agent id. `spawn()` still returns synchronously,
   * but an agent using worktree isolation is not running yet when it does —
   * copying the repo is an awaited git call. This is what `awaitStartup` hands
   * callers that must fail their tool call on a startup failure, and what
   * `waitForAll` waits on while a record is "running" with no `promise` yet.
   * Entries are dropped once the run is underway, and kept (rejected) after a
   * startup failure so a late `awaitStartup` still sees it.
   */
  private startups = new Map<string, Promise<void>>();

  /**
   * Every `record.promise` that has not settled yet. A settled promise stays on
   * its record, so this is what tells `isSettling` and `waitForSettled` a run is
   * over.
   */
  private unsettled = new Set<Promise<unknown>>();

  /**
   * Evicted agents that can still be reached by name, keyed by handle. Outlives
   * the 10-minute record cleanup — that timer exists to bound memory, not to
   * expire a conversation the user might still want — and is cleared alongside
   * completed records on session start/switch.
   */
  private tombstones = new Map<string, AgentTombstone>();

  /**
   * Agents waiting to start, tagged with the pool they wait on. One queue for
   * both pools: `drainQueue` picks the earliest entry whose own pool has room,
   * so neither can head-of-line-block the other, and every removal path
   * (`abort`, `abortAll`, `dispose`) stays a single filter.
   *
   * `release` wakes a caller blocked in `spawnAndWait`, and is fired once the
   * entry's `start` has SETTLED rather than at drain time: startup is async
   * now, so releasing earlier would wake the caller before `record.promise`
   * exists and it would read a still-starting agent as one that never ran.
   * Removing an entry from this array MUST release it — a queued record has no
   * promise to await, and pi has no tool-execution timeout to bail the caller
   * out.
   */
  private queue: { id: string; pool: Pool; start: () => Promise<void>; release: () => void }[] = [];
  /** Number of currently running background agents. */
  private runningBackground = 0;
  /** Number of currently running foreground (blocking) agents. */
  private runningForeground = 0;

  constructor(
    onComplete?: OnAgentComplete,
    maxConcurrent = DEFAULT_MAX_CONCURRENT,
    onStart?: OnAgentStart,
    onCompact?: OnAgentCompact,
    onUsage?: OnAgentUsage,
    onSteered?: OnAgentSteered,
    /**
     * Session-scoped reviewer/shared model route (see `src/model-routing.ts`). Optional so every
     * existing `new AgentManager()` — tests, and any host that wants raw
     * pass-through — keeps today's behavior exactly.
     */
    private routing?: SubagentRouting,
    /** Programmatic managers are headless unless the root activation injects UI authority. */
    private childConfirmations = new ChildConfirmationBridge(() => undefined),
  ) {
    this.onComplete = onComplete;
    this.onStart = onStart;
    this.onCompact = onCompact;
    this.onUsage = onUsage;
    this.onSteered = onSteered;
    this.maxConcurrent = maxConcurrent;
    // Cleanup completed agents after 10 minutes (but keep sessions for resume)
    this.cleanupInterval = setInterval(() => this.cleanup(), 60_000);
    this.cleanupInterval.unref();
  }

  /** Update the max concurrent background agents limit. */
  setMaxConcurrent(n: number) {
    this.maxConcurrent = Math.max(1, n);
    // Start queued agents if the new limit allows
    this.drainQueue();
  }

  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  /** Update the max concurrent foreground (blocking) agents limit. 0 = unlimited. */
  setMaxConcurrentForeground(n: number) {
    // Floor 0, not 1: unlimited is a meaningful value here and the default.
    this.maxConcurrentForeground = Math.max(0, n);
    // Start queued agents if the new limit allows — including everything, when
    // the limit is cleared back to unlimited mid-run.
    this.drainQueue();
  }

  getMaxConcurrentForeground(): number {
    return this.maxConcurrentForeground;
  }

  /** Update the cap on running nested children, over which nested spawns are refused. 0 = unlimited. */
  setMaxConcurrentNested(n: number) {
    // Nothing queues on this cap, so a change has nothing to drain.
    this.maxConcurrentNested = Math.max(0, n);
  }

  getMaxConcurrentNested(): number {
    return this.maxConcurrentNested;
  }

  /** Set the retry leg's model key (`"none"` disables it); undefined restores the default. */
  setFallbackModel(model: string | undefined) {
    this.fallbackModel = model;
  }

  getFallbackModel(): string | undefined {
    return this.fallbackModel;
  }

  /** Set the provider pool; `false` disables it and restores single-provider dispatch. */
  setTeamPolicy(policy: TeamPolicy | false) {
    // Re-declaring the policy starts fresh accounting: otherwise a cap lowered
    // mid-session would be judged against spend the operator just reset, and an
    // `usageUnknown` block could never be cleared from the file.
    this.teamPolicy = policy;
    this.teamUsage.clear();
    this.teamWarned.clear();
    this.retryBudget.clear();
    this.usageUnknown.clear();
  }

  getTeamPolicy(): TeamPolicy | false {
    return this.teamPolicy;
  }

  /** Charged tokens and wall time across every team this session has settled. */
  getTeamUsage(): { tokens: number; ms: number } {
    let tokens = 0;
    let ms = 0;
    for (const used of this.teamUsage.values()) {
      tokens += used.tokens;
      ms += used.ms;
    }
    return { tokens, ms };
  }

  setProviderPool(pool: ProviderPoolSettings | false) {
    this.providerPool = pool;
  }

  getProviderPool(): ProviderPoolSettings | false {
    return this.providerPool;
  }

  /**
   * Running nested children outside workflows — what `maxConcurrentNested`
   * caps. Read from the records rather than kept as a counter, so no start or
   * settle path can leak a slot.
   */
  private runningNestedCount(): number {
    let n = 0;
    for (const record of this.agents.values()) {
      if (record.parentAgentId === undefined || record.workflowId !== undefined) continue;
      // A stopped/completed child can still hold cleanup or other teardown
      // work after its outcome is recorded. Abort marks status at once, and
      // worktree cleanup can span an async settle tail. The unsettled run is
      // the only authority that this nested slot is still occupied.
      if (
        record.status === "running" ||
        this.startups.has(record.id) ||
        (record.promise !== undefined && this.unsettled.has(record.promise))
      ) n++;
    }
    return n;
  }

  /**
   * Which pool a spawn is charged to, or undefined for one that is charged to
   * neither (nested children, detached non-background spawns).
   *
   * Nothing here queues when the limit is unset — `poolHasRoom` reports an
   * unlimited pool as always having room, so that alone is what keeps the
   * default path identical. The `> 0` guard is belt and braces on top: it also
   * keeps the counter from churning and the settle path from calling a drain
   * that would find nothing to do. Both are unobservable, which is why no test
   * pins them; the observable half — that the default start stays synchronous —
   * is pinned in `test/foreground-concurrency.test.ts`.
   */
  private poolFor(record: AgentRecord): Pool | undefined {
    if (occupiesPoolSlot(record)) return "background";
    if (this.maxConcurrentForeground > 0 && occupiesForegroundSlot(record)) {
      // A blocking top-level spawn past the foreground cap is charged to the
      // background pool rather than queued behind the cap: pi dispatches one
      // message's tool calls in parallel, so serializing the batch would make
      // every call after the first wait on the first. It stays blocking and
      // inline (isBackground is untouched); only the slot it occupies moves.
      // If the background pool is full too, it queues there like any other
      // background work.
      return this.runningForeground < this.maxConcurrentForeground ? "foreground" : "background";
    }
    return undefined;
  }

  private poolHasRoom(pool: Pool): boolean {
    return pool === "background"
      ? this.runningBackground < this.maxConcurrent
      : this.maxConcurrentForeground === 0 || this.runningForeground < this.maxConcurrentForeground;
  }

  /**
   * Spawn an agent and return its ID immediately (for background use).
   * If the concurrency limit is reached, the agent is queued.
   *
   * The id comes back synchronously, but with `isolation: "worktree"` the agent
   * is not running yet when it does — the repo copy is an awaited git call.
   * Callers that must fail a tool call on a startup failure await
   * `awaitStartup(id)`; everyone else sees it on the record (status "error").
   */
  spawn(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: SubagentType,
    prompt: string,
    options: SpawnOptions,
  ): string {
    // Validate before the queue branch — a queued spawn should fail at the
    // call, not minutes later at drain. Throw (not warn): programmatic callers
    // can fix and retry; the RPC layer converts throws into error envelopes.
    assertValidSpawnCwd(options.cwd);
    const parentWorkflowId = options.parentAgentId === undefined
      ? undefined
      : this.agents.get(options.parentAgentId)?.workflowId;
    const workflowId = parentWorkflowId ?? options.workflowId;
    const effectiveOptions = workflowId === options.workflowId ? options : { ...options, workflowId };

    // Nested fan-out is capped by refusing, not queueing: a nested child cannot
    // queue — its parent waits on it while holding a slot — so refusing is the
    // only bound that cannot deadlock. The parent is told to do the work itself,
    // as Claude Code tells it over CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS. Only
    // nested children count; top-level agents have their pools, and a
    // workflow's agents the run's own cap.
    if (
      options.parentAgentId !== undefined &&
      options.workflowId === undefined &&
      this.maxConcurrentNested > 0 &&
      this.runningNestedCount() >= this.maxConcurrentNested
    ) {
      throw new Error(
        `Concurrent nested subagent limit reached. You can run ${this.maxConcurrentNested} nested subagents at once. Do not retry. ` +
          "Complete this task directly with your tools, or if the user wants more, " +
          "ask them to raise maxConcurrentNested in /agents → Settings.",
      );
    }

    // A reclaimed id must not be live: the record would replace the one in the
    // map, orphaning its run beyond the reach of stop and `abortAll()`.
    // Callers reopen only what they found evicted; this keeps that true.
    if (options.reclaim?.id !== undefined && this.agents.has(options.reclaim.id)) {
      throw new Error(`Agent ${options.reclaim.id} is still in memory, so it cannot be reopened from its saved session.`);
    }
    const id = options.reclaim?.id ?? randomUUID().slice(0, 17);
    const abortController = new AbortController();
    const record: AgentRecord = {
      id,
      type,
      // Owned children — nested, or a workflow's — are filtered out of every
      // top-level surface, so no handle: nothing can address them and they must
      // not consume a name a top-level sibling could otherwise take.
      handle: !isTopLevelAgent(effectiveOptions)
        ? undefined
        // A reclaimed handle is taken back as-is while it is free: it belongs to
        // the conversation this spawn is reopening, and re-deriving it would
        // lose the numbering.
        : this.reclaimable(options.reclaim?.handle, options.reclaim?.id)
          ?? assignHandle(handleBase(type), this.takenHandles()),
      description: options.description,
      // Reclaimed here, or filled in below from `name` — in which case it must
      // see the handle this record just took, since both come out of the same
      // namespace.
      alias: isTopLevelAgent(options) ? this.reclaimable(options.reclaim?.alias, options.reclaim?.id) : undefined,
      // Overwritten below when the spawn is actually queued; a foreground spawn
      // that queues flips to "queued" there rather than being guessed at here,
      // since the pool decision needs the finished record.
      status: options.isBackground ? "queued" : "running",
      toolUses: 0,
      startedAt: Date.now(),
      abortController,
      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
      ownUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
      compactionCount: 0,
      providerAttempts: 0,
      // Raw tri-state (not coerced to a boolean): true = background, false =
      // foreground (has an inline tool-result surface), undefined = caller never
      // declared it (e.g. a cross-extension RPC spawn). The widget's background-
      // only filter excludes only explicit `false`, so undefined agents — which
      // have no inline surface — stay visible instead of vanishing.
      isBackground: options.isBackground,
      // Whether anyone is awaiting this agent is a property of the agent, not
      // of the call that made it — and both settle paths need it long after
      // `options` has stopped being the interesting object.
      blocking: options.blocking,
      invocation: options.invocation,
      depth: options.depth ?? 1,
      parentAgentId: options.parentAgentId,
      workflowId,
      maxSubagentDepth: options.maxSubagentDepth,
      rootSessionId: options.rootSessionId,
      // A reopen continues this file until its session says otherwise (a fork
      // gets its own, set at session creation). Seeded so a run that fails
      // before it has a session still names the conversation in its saved
      // record and tombstone: without it, the next resume would be refused as
      // never saved.
      sessionFile: options.resumeSessionFile,
    };
    this.agents.set(id, record);
    // After the insert, so `takenHandles()` already counts this record's own
    // handle — a spawn named after its own type gets `explore-2`, not a
    // duplicate `explore` that would make resolution ambiguous.
    if (record.handle !== undefined && record.alias === undefined && options.name !== undefined) {
      record.alias = assignHandle(handleBase(options.name), this.takenHandles());
    }

    const args: SpawnArgs = { pi, ctx, type, prompt, options: effectiveOptions };

    const pool = this.poolFor(record);
    if (pool !== undefined && !options.bypassQueue && !this.poolHasRoom(pool)) {
      // Queue it — started when a running agent in the same pool completes.
      // Idempotent for background (already "queued"); the flip that matters is
      // a blocking foreground spawn, optimistically marked "running" above.
      record.status = "queued";
      // A queued record never reaches startAgent's signal wiring, so arm the
      // parent abort here or Esc could not release the position.
      if (!this.armQueuedAbort(id, options.signal)) return id;
      let release!: () => void;
      record.startGate = new Promise<void>(resolve => { release = resolve; });
      this.queue.push({
        id,
        pool,
        start: () => this.launch(id, record, args, pool),
        release: () => release(),
      });
      options.onQueued?.(id, this.queue.filter(e => e.pool === pool).length - 1);
      return id;
    }

    this.launch(id, record, args, undefined);
    return id;
  }

  /**
   * Wire a parent abort signal for a record that is about to be QUEUED.
   * `startAgent` does this for running agents, and a queued record never gets
   * there, so without this Esc could not release a queue position.
   *
   * Returns false when the signal is ALREADY aborted, in which case the record
   * is stopped here and must not be enqueued: `addEventListener` never fires on
   * an aborted signal, so a `spawnAndWait` on it would wait forever — pi has no
   * tool-execution timeout to bail it out.
   *
   * The listener is removable (`record.detachParentAbort`): `startAgent`
   * replaces it with its own, and `sendToBackground` must be able to take it
   * off, or the caller that armed it could stop a run it no longer owns.
   */
  /**
   * The team a record bills to: its top-level ancestor id, or `wf:<workflowId>`
   * for a workflow's children (which have no parent record). Nested and workflow
   * children therefore charge the same totals as their root.
   */
  private teamRootKey(record: AgentRecord): string {
    let cur: AgentRecord | undefined = record;
    for (let hops = 0; cur && cur.parentAgentId !== undefined && hops < 64; hops++) {
      const parent: AgentRecord | undefined = this.agents.get(cur.parentAgentId);
      if (!parent) break;
      cur = parent;
    }
    if (cur && cur.parentAgentId === undefined && cur.workflowId !== undefined && record.workflowId !== undefined) {
      return `wf:${cur.workflowId}`;
    }
    if (record.workflowId !== undefined && record.parentAgentId === undefined) return `wf:${record.workflowId}`;
    // Every top-level dispatch of this session is one team: the budget is per
    // root session activation, not per agent id.
    if (cur?.parentAgentId === undefined && cur?.workflowId === undefined) return "session";
    return cur?.id ?? record.id;
  }

  /**
   * The reason a dispatch must not start under the team policy, or undefined.
   * Spend limits are advisory: only an aborted caller refuses. Accounting keeps
   * running so the operator can see the spend, and `warnTeamSpend` reports it.
   */
  private admitDispatch(record: AgentRecord): string | undefined {
    if (this.teamPolicy === false) return undefined;
    if (record.abortController?.signal.aborted) return "Dispatch refused: the caller aborted before it started.";
    return undefined;
  }

  /** Charge a settled run to its team: tokens and wall ms, and flag unknown usage. */
  private chargeTeam(record: AgentRecord): void {
    // A refused or never-launched dispatch (budget, worktree failure) has no
    // spend to charge, and must not poison the team as "usage unknown".
    if ((record.providerAttempts ?? 0) === 0) return;
    const root = this.teamRootKey(record);
    const u = record.lifetimeUsage;
    const tokens = u ? u.input + u.output + u.cacheWrite : 0;
    const ms = record.startedAt !== undefined && record.completedAt !== undefined
      ? Math.max(0, record.completedAt - record.startedAt)
      : 0;
    const used = this.teamUsage.get(root) ?? { tokens: 0, ms: 0 };
    used.tokens += tokens;
    used.ms += ms;
    this.teamUsage.set(root, used);
    const reported = tokens > 0 || (u?.cost ?? 0) > 0;
    if (!reported) {
      record.usageUnknown = true;
      this.usageUnknown.add(root);
    }
    this.warnTeamSpend(root, used, record);
  }

  /**
   * Report crossing a soft threshold once per root and step. Warnings are the
   * whole contract here: nothing is refused, so an unattended run keeps going
   * and the operator sees the spend afterwards.
   */
  private warnTeamSpend(
    root: string,
    used: { tokens: number; ms: number },
    record: AgentRecord,
  ): void {
    const policy = this.teamPolicy;
    if (policy === false) return;
    const notify = (record as { teamNotify?: (message: string) => void }).teamNotify;
    if (notify === undefined) return;
    const steps = [0.5, 0.8, 1];
    const warn = (kind: "tokens" | "ms", value: number, limit: number): void => {
      const warned = this.teamWarned.get(root) ?? new Set<string>();
      this.teamWarned.set(root, warned);
      const crossed = steps.filter((step) => value >= limit * step).pop();
      if (crossed === undefined) return;
      const key = `${kind}@${crossed}`;
      if (warned.has(key)) return;
      warned.add(key);
      const pct = Math.round((value / limit) * 100);
      const shown = kind === "tokens" ? `${value} tokens` : `${Math.round(value / 1000)}s`;
      const cap = kind === "tokens" ? `${limit} warnTeamTokens` : `${Math.round(limit / 1000)}s warnTeamMs`;
      notify(
        `[team] spend ${shown} (${pct}% of ${cap}); warning only, no dispatch is refused.`,
      );
    };
    if (policy.warnTeamTokens !== undefined) warn("tokens", used.tokens, policy.warnTeamTokens);
    if (policy.warnTeamMs !== undefined) warn("ms", used.ms, policy.warnTeamMs);
  }

  private armQueuedAbort(id: string, signal?: AbortSignal): boolean {
    if (signal === undefined) return true;
    if (signal.aborted) {
      const record = this.agents.get(id);
      if (record) {
        record.status = "stopped";
        record.completedAt = Date.now();
      }
      return false;
    }
    const record = this.agents.get(id);
    if (record) this.armParentAbort(record, signal);
    return true;
  }

  /**
   * Stop `record` when its caller's `signal` aborts, replacing any listener an
   * earlier stage armed — at most one is live per record, so one call to
   * `detachParentAbort` cuts the run loose from its caller.
   */
  private armParentAbort(record: AgentRecord, signal: AbortSignal | undefined): void {
    this.detachParentAbort(record);
    if (signal === undefined) return;
    const onParentAbort = () => this.abort(record.id);
    signal.addEventListener("abort", onParentAbort, { once: true });
    record.detachParentAbort = () => signal.removeEventListener("abort", onParentAbort);
  }

  private detachParentAbort(record: AgentRecord): void {
    record.detachParentAbort?.();
    record.detachParentAbort = undefined;
  }

  /** Add `delta` to the running count of `pool`; no pool, no count. */
  private chargePool(pool: Pool | undefined, delta: 1 | -1): void {
    if (pool === "background") this.runningBackground += delta;
    else if (pool === "foreground") this.runningForeground += delta;
  }

  /**
   * Kick off an agent's startup and register it under `startups`. The returned
   * promise never rejects — the failure is delivered through `awaitStartup`,
   * and to the record.
   *
   * @param queuedPool - The pool this start was QUEUED on, or undefined for an
   *   immediate start. A queue drain can be minutes after `spawn()` returned,
   *   and nobody is awaiting `awaitStartup` by then, so a failure has to live
   *   on the record as status "error" — what drainQueue did when the throw was
   *   still synchronous. An immediate start instead drops the record, exactly
   *   as the throw out of `spawn()` did: no orphan in `listAgents()`, and the
   *   handle goes back.
   */
  private launch(id: string, record: AgentRecord, args: SpawnArgs, queuedPool: Pool | undefined): Promise<void> {
    const startup = this.startAgent(id, record, args).then(
      () => { this.startups.delete(id); },
      (err) => {
        this.startups.delete(id);
        // A team-budget refusal stays on the record so `/agents` shows why the
        // dispatch never started; other immediate startup failures still vanish.
        if (queuedPool !== undefined || (err instanceof TeamRefusal)) {
          // Mirrors settleRun: an inline caller gets this failure as a throw
          // out of spawnAndWait, so an unconsumed record would ALSO nudge the
          // session about it — the same failure reported twice. Keyed on the
          // record, not the queue's pool: a blocking spawn past the foreground
          // cap now queues on the background pool and is still awaited inline.
          if (!record.isBackground) record.resultConsumed = true;
          record.status = "error";
          record.error = err instanceof Error ? err.message : String(err);
          record.completedAt = Date.now();
          this.onComplete?.(record);
        } else {
          this.agents.delete(id);
        }
        // The agent never kept its slot (startAgent gives it back on failure),
        // so anything queued behind it can go now.
        this.drainQueue();
        throw err;
      },
    );
    this.startups.set(id, startup);
    // Nothing is obliged to await `startups` — swallow the rejection once here
    // so an unawaited startup can't take the process down, and hand callers
    // (drainQueue) that swallowed promise.
    return startup.catch(() => {});
  }

  /**
   * Resolves once the agent is actually running, and rejects with the startup
   * failure (strict worktree isolation) that `spawn()` used to throw before the
   * repo copy became async. Resolves immediately for an agent that is already
   * running, still queued, or unknown — so callers can await it unconditionally.
   *
   * Call it in the same tick as the `spawn()` it belongs to: a failed startup
   * takes its record (and this entry) with it, exactly as the throw did.
   */
  awaitStartup(id: string): Promise<void> {
    return this.startups.get(id) ?? Promise.resolve();
  }

  /**
   * Both models a fresh dispatch may use, or the reason it cannot run.
   *
   * Resolved here and not by the callers because every fresh dispatch surface —
   * the Agent tool, workflows, nested delegation, the scheduler and cross-
   * extension RPC — converges on `startAgent`, and only here is the catalog read
   * at the moment the work actually starts (a queued spawn can be minutes old).
   */
  private resolveRoute(ctx: ExtensionContext, options: SpawnOptions, type: string): RoutedModels | string {
    const routing = this.routing;
    if (routing === undefined) return "";
    const blocked = routingBlockReason(routing.state);
    if (blocked !== undefined) return blocked;

    const catalog = routing.catalogFor(ctx);
    const wanted = modelForSubagent(routing.state, type);
    // Both legs are validated up front: a fallback that cannot be resolved is a
    // latched route, and discovering that mid-task would waste the primary run.
    const model = this.exactCatalogModel(ctx, catalog, wanted);
    if (typeof model === "string") {
      recordUnavailableModel(routing.state, wanted);
      return this.latched(routing);
    }

    // A caller that named a model is answered, not ignored — but only after the
    // route is known to be runnable, so "change it with /subagent-model" is a
    // fix the user can actually apply.
    if (options.modelOverride !== undefined && options.model !== undefined) {
      const same = options.model.provider === model.provider && options.model.id === model.id;
      if (!same) {
        return `Model override "${options.modelOverride}" is refused: this session routes ${type} to ` +
          `${wanted}. Change it with /subagent-model.`;
      }
    }

    const routedThinking = thinkingForSubagent(routing.state, type);
    if (options.thinkingOverride !== undefined && routedThinking !== undefined
      && options.thinkingOverride !== routedThinking) {
      return `Thinking override "${options.thinkingOverride}" is refused: this session routes ${type} to ` +
        `${routedThinking}. Change it with /subagent-model.`;
    }

    // No configured leg means a provider failure surfaces on the routed model
    // rather than moving the work to another provider and subscription. The leg
    // itself is NOT resolved here: `/scoped-models` omitting it, or a stale
    // catalog entry, must not refuse a dispatch that never needs it.
    const fallbackKey = fallbackKeyFor(this.fallbackModel, wanted);
    const pool = this.providerPool;
    const members = pool === false ? [] : poolMembersFor(model, pool);
    // A leg inside the pool would re-try a seat this dispatch already spent.
    const legProvider = fallbackKey?.split("/")[0];
    const legSpent = legProvider !== undefined && members.includes(legProvider);
    const route: RoutedModels = fallbackKey === undefined || legSpent ? { model } : { model, fallbackKey };
    if (pool !== false && members.length > 1) {
      route.pool = { strategy: pool.strategy, members };
      route.ledger = { strategy: pool.strategy, members: [...members], attempts: [] };
    }
    return route;
  }

  /** The latched reason, announced to the UI exactly where the latch was set. */
  private latched(routing: SubagentRouting): string {
    const reason = routingBlockReason(routing.state) as string;
    routing.onLatch?.(reason);
    return reason;
  }

  /**
   * Resolves an exact `provider/model` key against the live catalog and returns
   * the Model instance, or the key itself when it cannot be served. Exact on
   * purpose: the route is a configured identity, and `resolveModel`'s fuzzy
   * matching would happily serve a different date-stamped sibling of it.
   */
  private exactCatalogModel(
    ctx: ExtensionContext,
    catalog: readonly ModelRef[],
    key: string,
  ): Model<any> | string {
    if (!catalog.some((candidate) => modelKey(candidate) === key)) return key;
    const slash = key.indexOf("/");
    const found = ctx.modelRegistry.find(key.slice(0, slash), key.slice(slash + 1)) as Model<any> | undefined;
    return found ?? key;
  }

  /**
   * One logical task, at most two model attempts.
   *
   * Only the model differs between attempts: same prompt, type, tools, options
   * and worktree, because a provider failure says nothing about the work. Any
   * non-provider failure — including an abort — returns immediately, so a task
   * failure can never consume the fallback.
   */
  private runRouted(
    startRun: (model?: Model<any>) => Promise<RunResult>,
    route?: RoutedModels,
    ctx?: ExtensionContext,
    record?: AgentRecord,
  ): Promise<RunResult> {
    // NOT an `async` method: every unrouted path must call the runner directly,
    // so a SYNCHRONOUS throw out of `runAgent` stays a startup failure the
    // spawn's caller can see. An async body would fold it into a rejected
    // promise that the completion tail swallows, and the spawn would look like
    // it started.
    if (this.routing === undefined || route === undefined) return startRun(route?.model);
    return this.runAttempts(startRun, route, ctx as ExtensionContext, record);
  }

  /**
   * True when an external stop already claimed the record. A provider failure
   * must not be recorded as a success, and a late result must not advance the
   * pool, after the caller asked for the dispatch to stop.
   */
  private stopped(record: AgentRecord | undefined): boolean {
    return record?.status === "stopped" || record?.abortController?.signal.aborted === true;
  }

  private async runAttempts(
    startRun: (model?: Model<any>) => Promise<RunResult>,
    route: RoutedModels,
    ctx: ExtensionContext,
    record?: AgentRecord,
  ): Promise<RunResult> {
    const candidates = this.poolCandidates(route, ctx);
    let lastError: unknown;
    let lastResult: RunResult | undefined;
    /** Tear down an attempt that never reaches the caller (provider retry). */
    const discardAttempt = async (): Promise<void> => {
      if (lastResult === undefined) return;
      const discarded = lastResult;
      lastResult = undefined;
      // Detach first: a concurrent eviction/shutdown must not dispose it twice.
      if (record?.session === discarded.session) record.session = undefined;
      if (record !== undefined) record.lifecycleRelease = undefined;
      await shutdownChildSession(discarded.session, discarded.lifecycleRelease);
    };
    // The first attempt is free; every LATER leg (pool rotation or the declared
    // fallback) spends one unit of the team's retry allowance.
    const root = record ? this.teamRootKey(record) : undefined;
    const retriesAllowed = this.teamPolicy === false ? Number.POSITIVE_INFINITY : this.teamPolicy.retries;
    if (root !== undefined && !this.retryBudget.has(root)) this.retryBudget.set(root, retriesAllowed);
    let launched = 0;
    const spendRetry = async (): Promise<boolean> => {
      if (root === undefined || launched === 0) return true;
      const left = this.retryBudget.get(root) ?? retriesAllowed;
      if (left <= 0) return false;
      this.retryBudget.set(root, left - 1);
      const base = this.teamPolicy === false ? 0 : this.teamPolicy.retryBaseMs;
      const delay = Math.min(base * 2 ** (retriesAllowed - left), 5000);
      if (delay > 0 && !(await this.sleepUnlessStopped(delay, record))) return false;
      return true;
    };
    for (const candidate of candidates) {
      // Cancellation fences the next seat: a stop that landed during the
      // previous attempt must not launch another child on a different provider.
      if (this.stopped(record)) {
        this.noteAttempt(route, candidate.key, "pool", "aborted");
        break;
      }
      if (!(await spendRetry())) {
        this.noteAttempt(route, candidate.key, "pool", "aborted", "team retry allowance exhausted or stopped");
        break;
      }
      // A failed seat never reaches the caller, so nothing will dispose it: a
      // provider retry that leaves the old session attached leaks its extension
      // handlers and its permission registration for the life of the process.
      await discardAttempt();
      if (this.stopped(record)) {
        throw new Error("stopped before the next provider attempt");
      }
      const toolsAtStart = record?.toolUses ?? 0;
      // A provider error AFTER the attempt already ran tools cannot be retried:
      // the same prompt in the same worktree would replay those side effects.
      const replayRisk = (): boolean => (record?.toolUses ?? 0) > toolsAtStart;
      launched++;
      try {
        const result = await startRun(candidate.model);
        if (result.aborted || this.stopped(record)) {
          this.noteAttempt(route, candidate.key, "pool", "aborted");
          return result;
        }
        if (result.failure === undefined) {
          this.noteAttempt(route, candidate.key, "pool", "success");
          this.markServed(route, candidate.key);
          return result;
        }
        if (!classifyProviderFailure({ isError: true, text: result.failure })) {
          // A task failure is evidence about the work, not the provider: never
          // spend another seat on it.
          this.noteAttempt(route, candidate.key, "pool", "task-error");
          return result;
        }
        if (replayRisk()) {
          this.noteAttempt(route, candidate.key, "pool", "provider-error", "tools already ran; not replayed");
          return result;
        }
        this.noteAttempt(route, candidate.key, "pool", "provider-error");
        lastResult = result;
        lastError = undefined;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (!classifyProviderFailure({ isError: true, text: detail })) {
          this.noteAttempt(route, candidate.key, "pool", "task-error");
          throw error;
        }
        if (replayRisk()) {
          this.noteAttempt(route, candidate.key, "pool", "provider-error", "tools already ran; not replayed");
          throw error;
        }
        this.noteAttempt(route, candidate.key, "pool", "provider-error");
        lastError = error;
        lastResult = undefined;
      }
    }

    // The pool is spent. The configured cross-provider leg is the only further
    // move, and it is resolved AT FAILURE TIME: a leg withdrawn from this
    // session's scope must not turn the last real failure into a routing error.
    if (route.fallbackKey !== undefined && !this.stopped(record) && await spendRetry()) {
      const key = route.fallbackKey;
      const fallback = this.exactCatalogModel(ctx, (this.routing as SubagentRouting).catalogFor(ctx), key);
      if (typeof fallback === "string") {
        ctx.ui?.notify?.(
          `[routing] retry leg ${key} is unavailable in this session; reporting ${modelKey(route.model)}'s failure`,
          "warning",
        );
        this.noteAttempt(route, key, "fallback", "skipped");
      } else {
        // Same rule for the cross-provider leg: the pooled attempts are spent.
        await discardAttempt();
        if (this.stopped(record)) {
          throw new Error("stopped before the fallback attempt");
        }
        try {
          const result = await startRun(fallback);
          if (result.aborted || this.stopped(record)) {
            this.noteAttempt(route, key, "fallback", "aborted");
            return result;
          }
          if (result.failure === undefined) {
            this.noteAttempt(route, key, "fallback", "success");
            this.markServed(route, key);
            return result;
          }
          const outcome: ProviderAttemptOutcome = classifyProviderFailure({ isError: true, text: result.failure })
            ? "provider-error"
            : "task-error";
          this.noteAttempt(route, key, "fallback", outcome);
          return result;
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const outcome: ProviderAttemptOutcome = classifyProviderFailure({ isError: true, text: detail })
            ? "provider-error"
            : "task-error";
          this.noteAttempt(route, key, "fallback", outcome);
          throw error;
        }
      }
    }

    if (lastError !== undefined) throw lastError;
    if (lastResult !== undefined) return lastResult;
    throw new Error(`No provider could run ${modelKey(route.model)}: every pool member was missing from this session's catalog.`);
  }

  /**
   * Resolve after `ms`, or `false` if the record was stopped meanwhile. Abortable
   * by the record's own signal, so a stop cancels a pending backoff.
   */
  private sleepUnlessStopped(ms: number, record?: AgentRecord): Promise<boolean> {
    const signal = record?.abortController?.signal;
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(ok);
      };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(true), ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * The seats this dispatch may try, in order.
   *
   * A non-pooled route is a single candidate, so the loop above is also the
   * ordinary one-provider path. Pooled candidates resolve at dispatch time and
   * a member whose `provider/<routed id>` is absent from this session's catalog
   * is recorded as `skipped`, never allowed to refuse the dispatch.
   */
  private poolCandidates(
    route: RoutedModels,
    ctx: ExtensionContext,
  ): Array<{ key: string; model: Model<any> }> {
    if (route.pool === undefined) return [{ key: modelKey(route.model), model: route.model }];
    const catalog = (this.routing as SubagentRouting).catalogFor(ctx);
    const members = route.pool.members;
    const candidates: Array<{ key: string; model: Model<any> }> = [];
    for (const provider of members) {
      const key = `${provider}/${route.model.id}`;
      const model = this.exactCatalogModel(ctx, catalog, key);
      if (typeof model === "string") {
        this.noteAttempt(route, key, "pool", "skipped");
        continue;
      }
      candidates.push({ key, model });
    }
    // No cached-anchor exception: the catalog is re-read here but the worktree
    // await can move it again, and a seat that is no longer selectable must not
    // be launched just because it was the routed model when the dispatch began.
    return candidates;
  }

  private noteAttempt(
    route: RoutedModels,
    key: string,
    leg: "pool" | "fallback",
    outcome: ProviderAttemptOutcome,
    detail?: string,
  ): void {
    if (route.ledger === undefined) return;
    const reason = detail ??
      (outcome === "skipped" ? "not in session catalog"
        : outcome === "provider-error" ? "provider error"
          : outcome === "task-error" ? "task failure"
            : undefined);
    route.ledger.attempts.push({ key, leg, outcome, ...(reason === undefined ? {} : { reason }) });
  }

  private markServed(route: RoutedModels, key: string): void {
    if (route.ledger !== undefined) route.ledger.servedModelKey = key;
  }

  /** Actually start an agent (called immediately or from queue drain). */
  private async startAgent(
    id: string,
    record: AgentRecord,
    { pi, ctx, type, prompt, options }: SpawnArgs,
  ) {
    // Re-validate a caller-supplied cwd: queued spawns can start minutes after
    // spawn()'s check, and the directory may be gone by then (TOCTOU). Same
    // curated errors; drainQueue parks a throw on the record as an error.
    assertValidSpawnCwd(options.cwd);
    // Single resolution point for the caller-supplied cwd — the worktree base
    // repo and both cleanup calls below MUST agree on this value forever.
    const customCwd = options.cwd ?? undefined; // null (RPC "unset") → undefined
    const baseCwd = customCwd ?? ctx.cwd;

    // The route is resolved BEFORE the pool slot and the worktree: a config that
    // cannot run must fail without claiming either. `resumeSessionFile` is
    // deliberately exempt — a resumed conversation keeps the model its stored
    // session already has, and must still open while the route is latched.
    const routed = this.routing !== undefined && isRoutingEnabled() && options.resumeSessionFile === undefined
      ? this.resolveRoute(ctx, options, type)
      : undefined;
    if (typeof routed === "string") throw new Error(routed);
    // Spend thresholds are advisory; the notifier lives on the record because
    // the charge happens at settle, long after this ctx is gone.
    (record as { teamNotify?: (message: string) => void }).teamNotify = ctx.ui?.notify;
    // Refused before the pool slot, the worktree or any prompt.
    const refusal = this.admitDispatch(record);
    if (refusal !== undefined) throw new TeamRefusal(refusal);
    // The ledger is shared by reference: attempts are appended as they happen,
    // and the settled record persists the same object.
    if (routed?.ledger !== undefined) record.providerRoute = routed.ledger;
    const routedThinking = this.routing !== undefined && routed !== undefined
      ? thinkingForSubagent(this.routing.state, type)
      : undefined;
    record.requestedThinking = routedThinking ?? options.thinkingLevel
      ?? options.invocation?.requestedThinking ?? options.invocation?.thinking;

    // Take the running state — and with it the concurrency slot — BEFORE the
    // first await. Creating a worktree is an awaited git call, and drainQueue
    // reads the pool counters synchronously in a loop: incrementing after the
    // await would let it start every queued agent at once while the first is
    // still copying its repo. Claiming "running" here also keeps abort() and
    // abortAll() able to reach an agent whose worktree is still being created.
    //
    // The pool is resolved ONCE, here, and recorded for `settleRun`:
    // `poolFor` reads `maxConcurrentForeground`, which the user can change from
    // `/agents → Settings` mid-run, so recomputing it at settle time would
    // decrement a pool this run never charged (counter underflow, limit
    // silently lifted) or skip the decrement for one it did (leaked slot —
    // every later blocking spawn queues forever). Only `sendToBackground`
    // changes it afterwards, moving the counters with it. The two startup exits
    // below never reach `settleRun`, so they hand the slot back themselves.
    record.chargedPool = this.poolFor(record);
    record.status = "running";
    record.startedAt = Date.now();
    record.startGate = undefined;
    this.chargePool(record.chargedPool, 1);

    // Worktree isolation: try to create a temporary git worktree. Strict —
    // fail loud if not possible (no silent fallback to main tree). Done BEFORE
    // the run is kicked off so a failure doesn't leave a half-running agent.
    // The project switch is enforced here as well as at the tool boundary
    // because cross-extension RPC forwards its options unvalidated — a schema
    // that omits the field can't stop a caller that never saw the schema.
    // The agent file's `isolation:` is resolved here too, not by each caller:
    // mentions pass none, and RPC forwards only its caller's value. Workflow
    // children are the exception, as in Claude Code, whose workflow agent()
    // reads only the script's option and ignores the definition's.
    // A reopen never gets a worktree, as in Claude Code: a fresh copy of HEAD
    // would not hold the earlier run's edits, and a reopen whose old worktree
    // held any is refused before it gets here (`reopenTarget`).
    const isolation = options.resumeSessionFile !== undefined
      ? undefined
      : options.workflowId !== undefined
        ? options.isolation
        : getAgentConfig(type)?.isolation ?? options.isolation;
    let worktreeCwd: string | undefined;
    let serenaProbes: string[] | undefined;
    if (isolation === "worktree" && isWorktreeIsolationEnabled()) {
      // A stop that landed during startup (before this await) must not create
      // a worktree at all: nothing would ever clean it up.
      if (this.stopped(record)) {
        this.chargePool(record.chargedPool, -1);
        this.drainQueue();
        return;
      }
      const wt = await createWorktree(pi, baseCwd, id);
      if (!wt) {
        this.chargePool(record.chargedPool, -1);
        throw new Error(
          'Cannot run with isolation: "worktree" — not a git repo, no commits yet, or `git worktree add` failed. ' +
          'Initialize git and commit at least once, or omit `isolation`.',
        );
      }
      record.worktree = wt;
      // workPath preserves subdirectory scoping for caller-supplied cwds: a
      // cwd deep in a monorepo maps to the same subdir inside the copy, not
      // the copied repo's root. Plain worktree spawns keep the historical
      // behavior (agent at the copy's root) — moving them to workPath would
      // also move .pi config discovery when the parent session sits in a repo
      // subdirectory, silently dropping extensions/skills.
      worktreeCwd = customCwd !== undefined ? wt.workPath : wt.path;
      this.worktreeRepos.add(baseCwd);
      // The widget's "worktree" tag reads this; only callers that resolve the
      // agent file themselves seed it.
      record.invocation ??= {};
      record.invocation.isolation = "worktree";

      // No longer "running" means a stop landed while the copy was being made
      // (abort(), abortAll()) — a window that did not exist when creation was
      // synchronous. The record is already terminal, so launching the run would
      // burn tokens on work nobody is waiting for: discard the fresh (and by
      // definition unchanged) worktree instead.
      if (record.status !== "running") {
        this.chargePool(record.chargedPool, -1);
        record.worktreeResult = await cleanupWorktree(pi, baseCwd, wt, options.description);
        this.drainQueue();
        return;
      }

      // Seed the fresh copy before the child session exists. Operator-only
      // config: a project file cannot select what runs here. Failure discards
      // the worktree and fails the dispatch; it never runs unisolated.
      try {
        const setupProject = worktreeSetupFor(loadWorktreeSetup(baseCwd), wt.sourceRoot);
        if (setupProject) {
          if (worktreeCwd !== wt.path) {
            throw new Error(
              `worktree setup does not support a subdirectory-scoped cwd (${worktreeCwd}); ` +
                `the Serena project root would not be the worktree root ${wt.path}`,
            );
          }
          await prepareWorktree({
            sourceRoot: wt.sourceRoot,
            worktreeRoot: wt.path,
            project: setupProject,
            ...(record.abortController ? { signal: record.abortController.signal } : {}),
          });
          if (setupProject.serena && setupProject.probes.length > 0) serenaProbes = setupProject.probes;
        }
      } catch (err) {
        record.worktree = undefined;
        await removeWorktree(pi, baseCwd, wt.path);
        this.chargePool(record.chargedPool, -1);
        throw new Error(
          `Worktree setup failed for ${wt.path}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    this.onStart?.(record);

    // Wire parent abort signal to stop the subagent when the parent is interrupted.
    // A queued spawn can start minutes after the caller handed us its signal,
    // by which time it may already be aborted — and `addEventListener` would
    // never fire, leaving a child the parent can no longer reach.
    if (options.signal?.aborted) this.abort(id);
    else this.armParentAbort(record, options.signal);
    const detach = () => this.detachParentAbort(record);
    // Per-dispatch wall clock. `abort` stops the run; in-flight tools finish
    // (bash is not killed), as documented for the abort path.
    const maxMs = this.teamPolicy === false ? undefined : this.teamPolicy.maxDispatchMs;
    if (maxMs !== undefined && maxMs > 0) {
      record.dispatchTimer = setTimeout(() => {
        record.dispatchTimer = undefined;
        this.abort(id);
      }, maxMs);
    }

    // `model ?? options.model`: the unrouted paths (no router, routing disabled,
    // or a resume) must reproduce the old call exactly, including the caller's
    // own resolution.
    const startRun = (model: Model<any> | undefined) => {
      record.providerAttempts = (record.providerAttempts ?? 0) + 1;
      const selectedModel = model ?? options.model;
      if (selectedModel !== undefined) record.selectedModelId = modelKey(selectedModel);
      return runAgent(ctx, type, prompt, {
        pi,
      agentId: id,
      model: model ?? options.model,
      maxTurns: options.maxTurns,
      isolated: options.isolated,
      inheritContext: options.inheritContext,
      thinkingLevel: routedThinking ?? options.thinkingLevel,
      structuredOutput: options.structuredOutput,
      disallowedTools: options.disallowedTools,
      resumeSessionFile: options.resumeSessionFile,
      nested: options.parentAgentId !== undefined,
      workflow: options.workflowId !== undefined,
      // Worktree wins for the working dir (the agent must run in the copy —
      // which, with a custom cwd, was created from that target). Config stays
      // with the parent project when a caller-supplied cwd is in play; it must
      // stay undefined otherwise so plain worktree runs keep resolving config
      // (incl. relative extension paths and memory) inside the worktree copy.
      cwd: worktreeCwd ?? customCwd,
      // Set iff a worktree was created (see above) — names the directory the
      // copy came from, so the prompt can tell the agent not to work there.
      worktreeBase: worktreeCwd ? baseCwd : undefined,
      ...(serenaProbes ? { serenaReadiness: { probes: serenaProbes } } : {}),
      configCwd: options.configCwd ?? (customCwd !== undefined ? ctx.cwd : undefined),
      signal: record.abortController!.signal,
      childConfirmation: this.childConfirmations.forChild(
        id,
        record.alias ?? record.handle ?? type,
      ),
      onToolActivity: (activity) => {
        if (activity.type === "end") record.toolUses++;
        options.onToolActivity?.(activity);
      },
      onTurnEnd: options.onTurnEnd,
      onTextDelta: options.onTextDelta,
      onAssistantUsage: (usage, observed) => {
        addUsage(record.lifetimeUsage, usage);
        addUsage(record.ownUsage, usage);
        this.onUsage?.(record, usage, observed);
        options.onAssistantUsage?.(usage);
      },
      onCompaction: (info) => {
        record.compactionCount++;
        this.onCompact?.(record, info);
        options.onCompaction?.(info);
      },
      nestedRuntime: {
        manager: this,
        parentAgentId: id,
        depth: record.depth ?? 1,
        maxSubagentDepth: record.maxSubagentDepth,
      },
      onSessionCreated: (session) => {
        record.session = session;
        // Capture now, while the session object exists: after eviction this
        // path is the only thing that can reopen the conversation, and an
        // in-memory session reports undefined, which correctly means
        // "nothing to come back to".
        // Optional chaining, not defensiveness for its own sake: this is the
        // only field read off the session at creation, so an older pi or a
        // stubbed session must degrade to "not resumable" rather than throw
        // and take the whole spawn down with it.
        record.sessionFile = session.sessionManager?.getSessionFile?.();
        // Same reason, different field: the model and thinking level are only
        // knowable once pi has resolved its defaults and clamped the level to
        // what the model supports. Writing them back here makes the record
        // authoritative, so every surface reads one place instead of each
        // re-deriving "session, else the request" for itself.
        if (session.model) {
          record.selectedModelId = modelKey(session.model);
          record.invocation ??= {};
          // Read the kept request first: a caller's level survives being clamped
          // AND, one line later, being replaced by the effective one.
          const requested = record.invocation.requestedThinking ?? record.invocation.thinking;
          Object.assign(record.invocation, describeModel(session.model));
          // Guarded for the reason above: a session that reports no level keeps
          // the request rather than losing it. Overwriting unconditionally would
          // turn an older or stubbed session into a blank `thinking:` tag, which
          // is worse than the stale-but-true value it replaced.
          if (session.thinkingLevel) {
            record.invocation.thinking = session.thinkingLevel;
            if (requested && requested !== session.thinkingLevel) {
              record.invocation.requestedThinking = requested;
            }
          }
        }
        // Flush any steers that arrived before the session was ready
        if (record.pendingSteers?.length) {
          for (const msg of record.pendingSteers) {
            session.steer(msg).catch(() => {});
          }
          record.pendingSteers = undefined;
        }
        options.onSessionCreated?.(session);
      },
      });
    };

    const promise = this.runRouted(startRun, routed as RoutedModels | undefined, ctx, record)
      .then(async ({ responseText, session, aborted, steered, failure, structuredJson, structuredRetried, lifecycleRelease }) => {
        this.settleOutcome(record, { text: responseText, failure, aborted, steered });
        // Kept beside `result`, never inside it: `result` is prose meant for a
        // reader — it is previewed, transcribed, and appended to below — while
        // this is a machine-readable payload one caller asked for by schema.
        record.structuredJson = structuredJson;
        record.structuredRetried = structuredRetried;
        record.session = session;
        record.lifecycleRelease = lifecycleRelease;

        detach();

        // Final flush of streaming output file
        if (record.outputCleanup) {
          try { record.outputCleanup(); } catch { /* ignore */ }
          record.outputCleanup = undefined;
        }

        // Clean up worktree if used
        if (record.worktree) {
          // The one moment the child's tree still exists and the child is done
          // writing to it. try/catch, not decoration: a hook that throws must
          // not leave the worktree behind.
          if (options.onBeforeWorktreeCleanup) {
            try {
              await options.onBeforeWorktreeCleanup(record.worktree.path);
            } catch { /* ignore — never block cleanup */ }
          }
          const wtResult = await cleanupWorktree(pi, baseCwd, record.worktree, options.description);
          record.worktreeResult = wtResult;
          if (wtResult.hasChanges && wtResult.branch) {
            // With a caller-supplied cwd the branch lives in THAT repo, not the
            // parent session's — say so, or the orchestrator merges in the wrong repo.
            const repoNote = customCwd !== undefined ? ` in \`${baseCwd}\`` : "";
            // Appended to the prose only. A structured child's caller parses
            // `structuredJson`, which stays untouched — but `result` is also
            // what a human reads, so the note still belongs on it.
            record.result = (record.result ?? "") +
              `\n\n---\nChanges saved to branch \`${wtResult.branch}\`${repoNote}. Merge with: \`git merge ${wtResult.branch}\`${customCwd !== undefined ? ` (run in \`${baseCwd}\`)` : ""}`;
          }
        }

        this.abortOwnedChildren(id);

        this.settleRun(record, true);
        return responseText;
      })
      .catch(async (err) => {
        // Don't overwrite status if externally stopped via abort()
        if (record.status !== "stopped") {
          record.status = "error";
        }
        record.error = err instanceof Error ? err.message : String(err);
        record.completedAt ??= Date.now();

        detach();

        // Final flush of streaming output file on error
        if (record.outputCleanup) {
          try { record.outputCleanup(); } catch { /* ignore */ }
          record.outputCleanup = undefined;
        }

        // Best-effort worktree cleanup on error
        if (record.worktree) {
          try {
            const wtResult = await cleanupWorktree(pi, baseCwd, record.worktree, options.description);
            record.worktreeResult = wtResult;
          } catch { /* ignore cleanup errors */ }
        }

        this.abortOwnedChildren(id);

        this.settleRun(record, false);
        return "";
      });

    this.trackRun(record, promise);

    // Notify caller that spawn is complete (record is in the map, promise is set).
    // Called synchronously — onSessionCreated fires asynchronously inside runAgent.
    // Used by spawnAndWait to let the caller set up output files before streaming
    // starts. Read off the options, so a spawn that started from a queue drain
    // still reaches the caller that queued it.
    options.onSpawned?.(id);
  }

  /**
   * The shared tail of both settle paths: release whatever pool slot the run
   * held, notify, and let the queue drain into the freed slot.
   *
   * The decrement lives HERE and nowhere else. `abort()` on a running record
   * only fires its controller and leaves the run to settle normally, so
   * decrementing there too would double-free — permanently lifting the limit.
   *
   * Foreground agents fire `onComplete` for lifecycle symmetry, with
   * `resultConsumed` set so the callback skips notifications the inline result
   * already delivered.
   *
   * @param guardCallback swallow a throwing `onComplete` (the success path does;
   *   the error path historically did not, and keeps not doing so).
   *
   * Releases `record.chargedPool` — the pool the run was charged to at start
   * (or moved to by `sendToBackground`), never a recomputed one, so a mid-run
   * change to `maxConcurrentForeground` can't make the release disagree with
   * the acquire.
   */
  private settleRun(record: AgentRecord, guardCallback: boolean): void {
    if (record.dispatchTimer !== undefined) {
      clearTimeout(record.dispatchTimer);
      record.dispatchTimer = undefined;
    }
    this.chargeTeam(record);
    if (!record.isBackground) record.resultConsumed = true;
    // Nobody waits on a settled run; a later foreground resume must not look
    // like a spawn `sendToBackground` could hand off.
    record.blocking = false;
    const pool = record.chargedPool;
    this.chargePool(pool, -1);

    if (guardCallback) {
      try { this.onComplete?.(record); } catch { /* ignore completion side-effect errors */ }
    } else {
      this.onComplete?.(record);
    }

    // The isBackground half reproduces the pre-pool condition exactly — a
    // background settle has always drained, even for a nested child that held
    // no slot — so that path is unchanged whether or not the foreground pool is
    // on. The `pool` half only adds the drain a freed FOREGROUND slot needs.
    // A drain with nothing freed is a no-op anyway, but "no-op" is a claim
    // about reachability, and matching the old condition needs no such claim.
    if (record.isBackground || pool !== undefined) this.drainQueue();
  }

  /**
   * Stop the nested children a settled parent owns. Only their owner can read
   * their results, so a child outliving its parent would burn tokens with no
   * way to reach it. A parent that finishes normally has already waited for its
   * children (the runner drains them), so this catches the paths that cut the
   * drain short: a stop, an error, the turn limit. Grandchildren are covered
   * transitively — each abort lands in that child's own settle path.
   */
  private abortOwnedChildren(parentId: string): void {
    for (const [id, record] of this.agents) {
      if (record.parentAgentId === parentId) this.abort(id);
    }
  }

  /**
   * What a child's run is still waiting on: its worktree startup, or the run
   * itself. Nested children hold no pool slot, so they never queue. A stopped
   * child stays pending until its run ends, so its result is final when it is
   * read. Empty once it has settled.
   */
  private pendingRun(record: AgentRecord): Promise<unknown>[] {
    const pending: Promise<unknown>[] = [];
    const startup = this.startups.get(record.id);
    if (startup) pending.push(startup);
    // A foreground resume's promise is not tracked in `unsettled`; its status is.
    if (record.promise && (record.status === "running" || this.unsettled.has(record.promise))) {
      pending.push(record.promise);
    }
    return pending;
  }

  /** The nested children `parentId` owns whose runs have settled. */
  settledChildren(parentId: string): AgentRecord[] {
    return [...this.agents.values()].filter(r => r.parentAgentId === parentId && this.pendingRun(r).length === 0);
  }

  /**
   * Wait until one of `parentId`'s still-running children settles, or finishes
   * starting up. False at once when none is pending, so a caller can loop on it
   * until its children are all done.
   */
  async waitForChild(parentId: string, since = 0): Promise<boolean> {
    const pending = [...this.agents.values()]
      .filter(r => r.parentAgentId === parentId && r.startedAt >= since)
      .flatMap(r => this.pendingRun(r));
    if (pending.length === 0) return false;
    await Promise.race(pending.map(p => p.then(() => {}, () => {})));
    return true;
  }

  /**
   * Start queued agents up to each pool's concurrency limit.
   *
   * `findIndex` on the entry's OWN pool rather than `shift`: with one queue
   * serving two independent limits, a saturated foreground pool at the head
   * would otherwise stall every background agent behind it. Taking the earliest
   * eligible entry keeps FIFO within each pool, which is what callers see.
   */
  private drainQueue() {
    for (;;) {
      const i = this.queue.findIndex(e => {
        if (this.poolHasRoom(e.pool)) return true;
        // A blocking overflow queued on background when that pool filled is
        // still inline work: once a foreground slot frees, startAgent will
        // recompute it into foreground. Ordinary background entries are not
        // eligible for foreground.
        const record = this.agents.get(e.id);
        return e.pool === "background" && !!record?.blocking && !record.isBackground
          && this.poolHasRoom("foreground");
      });
      if (i === -1) return;
      const [next] = this.queue.splice(i, 1);
      const record = this.agents.get(next.id);
      // Stale entries (aborted while queued) are not started — but are still
      // released, since nothing else will.
      if (record?.status !== "queued") { next.release(); continue; }
      // Detached, and never rejects: a late failure (e.g. strict worktree
      // isolation) lands on the record inside `launch`, exactly as the
      // synchronous throw did here before, and draining continues either way.
      //
      // The release waits for that startup to SETTLE rather than firing here.
      // Startup is async now, so a release at drain time would wake a blocked
      // `spawnAndWait` while `record.promise` was still undefined, and it would
      // read a perfectly healthy agent as one that never ran.
      void next.start().then(() => next.release(), () => next.release());
    }
  }

  /**
   * Remove queued entries and wake anyone blocked on them. The single point
   * that enforces "leaving the queue releases the waiter" — a missed release is
   * an unbounded hang, not a failed call.
   */
  private dequeue(pred: (entry: { id: string; pool: Pool }) => boolean): void {
    const kept: typeof this.queue = [];
    for (const entry of this.queue) {
      if (pred(entry)) entry.release();
      else kept.push(entry);
    }
    this.queue = kept;
  }

  /**
   * Spawn an agent and wait for completion (foreground use).
   * Charged to the foreground pool (`maxConcurrentForeground`, unlimited by
   * default) when it has room; a blocking spawn past that cap is charged to
   * background capacity instead of queueing behind it, and still runs inline.
   * Returns { id, record } so callers can access the agent ID.
   *
   * @param onSpawned - Called synchronously once the run is kicked off, before
   *   onSessionCreated fires. Use this to set record.outputFile so
   *   streamToOutputFile can pick it up.
   */
  async spawnAndWait(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: SubagentType,
    prompt: string,
    options: Omit<SpawnOptions, "isBackground">,
    onSpawned?: (id: string) => void,
  ): Promise<{ id: string; record: AgentRecord }> {
    // `blocking` is what maxConcurrentForeground bounds, and this is its only
    // source. onSpawned rides on the options rather than on a field of this
    // manager: a queued spawn starts at drain time, long after any install/
    // restore pair around this call would have put the field back — and it now
    // fires after an await (worktree creation) even on the immediate path.
    const id = this.spawn(pi, ctx, type, prompt, {
      ...options,
      isBackground: false,
      blocking: true,
      onSpawned,
    });
    const record = this.agents.get(id)!;

    // Queued: nothing to await yet — the promise appears when the drain starts
    // it. The gate resolves (never rejects) on every path out of the queue,
    // start and abort alike, so a rejection can never escape into the caller's
    // tool `execute` and take down pi's whole Promise.all tool batch.
    if (record.status === "queued") await record.startGate;

    // The run promise only exists once startup is past its awaited repo copy —
    // without this the call would return before the agent had started at all.
    // A startup failure (strict worktree isolation) rejects here, which is what
    // the immediate path owes its caller: the Agent tool reports failure by
    // letting this throw out of `execute`. A queued spawn's failure landed on
    // the record instead (nobody was awaiting `startups` at drain time) and is
    // rethrown below, so the contract is the same either way.
    await this.awaitStartup(id);

    // undefined when it was aborted while queued, or stopped mid-copy, and so
    // never ran — the record is already terminal with a completedAt, which is
    // what the caller renders.
    if (record.promise) await record.promise;

    // A record that ended "error" without ever getting a promise never ran: the
    // same startup failure spawn() rethrows on the immediate path (#179). Keep
    // one contract rather than letting queue pressure decide whether a strict
    // worktree failure throws or returns as a result.
    if (record.promise === undefined && record.status === "error") {
      throw new Error(record.error ?? "Agent failed to start");
    }
    return { id, record };
  }

  /**
   * Hand a live run to the background without restarting it. The session,
   * promise, in-flight turn, transcript and worktree all continue under the
   * same id; what changes is who answers for it. The caller's parent-abort
   * listener comes off (its Esc no longer reaches the run — `abort()` and
   * `/agents` still do), the slot moves to the background pool, and the run
   * then settles through the ordinary background path, since `settleRun`
   * reads the live `isBackground` and `chargedPool`.
   *
   * Releasing the caller is the caller's job — the `Agent` tool races its own
   * wake-up against `spawnAndWait`. This only refuses what it can see: a run
   * nobody is blocking on (a background or detached spawn, one already handed
   * off, or a foreground RESUME — `blocking` is cleared when the spawned run
   * settles, and a resume never charged the slot this would move), and one
   * that reports through something other than the session (a nested child, a
   * workflow's agent).
   *
   * The background slot is taken even when the pool is full: suspending a
   * live run is not an option, so it runs over the limit and queued
   * background work waits for the count to drop, as with `bypassQueue`.
   */
  sendToBackground(id: string): boolean {
    const record = this.agents.get(id);
    if (!record?.blocking || !isTopLevelAgent(record) || record.status !== "running" || !record.promise) return false;

    this.detachParentAbort(record);
    this.chargePool(record.chargedPool, -1);
    record.chargedPool = "background";
    this.chargePool(record.chargedPool, 1);
    record.blocking = false;
    record.isBackground = true;
    record.resultConsumed = false;
    // A freed foreground slot may have unblocked a queued blocking spawn.
    this.drainQueue();
    return true;
  }

  /**
   * Resume an existing agent session with a new prompt.
   */
  async resume(
    id: string,
    prompt: string,
    signal?: AbortSignal,
    options?: ResumeOptions,
  ): Promise<AgentRecord | undefined> {
    const record = this.agents.get(id);
    if (!record?.session) return undefined;

    // Re-entering an active or queued session would replace its abort controller
    // or run a second prompt against the same SDK session.
    if (record.status === "running" || record.status === "queued") return undefined;
    // A stopped run whose promise has not settled still owns the session and its controller.
    if (this.pendingRun(record).length > 0) return undefined;

    // Background resume: settle asynchronously and notify on completion exactly
    // like a background spawn, returning immediately with the record still
    // "running" — or "queued" when at the concurrency limit. Previously
    // run_in_background was ignored on resume (the Agent tool's resume branch
    // returned before its background branch, and resume() only ever awaited
    // inline), so a resumed agent always blocked the caller until it finished.
    if (options?.isBackground) {
      record.isBackground = true;
      record.resultConsumed = false;
      record.result = undefined;
      record.error = undefined;
      record.completedAt = undefined;
      record.status = "queued";

      const start = () => this.startResume(id, record, prompt, signal, options);
      if (occupiesPoolSlot(record) && !this.poolHasRoom("background")) {
        // At the concurrency limit — queue it, drains when a slot frees. A
        // detached resume has no inline caller, hence nothing to release. The
        // queue is shared with spawns, whose startup is async, so entries are
        // promise-shaped even though a resume starts synchronously; failures
        // land on the record here, since drainQueue no longer catches.
        this.queue.push({
          id,
          pool: "background",
          start: async () => {
            try {
              start();
            } catch (err) {
              record.status = "error";
              record.error = err instanceof Error ? err.message : String(err);
              record.completedAt = Date.now();
              this.onComplete?.(record);
            }
          },
          release: () => {},
        });
      } else {
        start();
      }
      return record;
    }

    // Foreground resume: run inline and return the settled record.
    record.status = "running";
    record.startedAt = Date.now();
    record.completedAt = undefined;
    record.result = undefined;
    record.error = undefined;
    // Fresh controller, as on the detached path: `abort()` fires whatever
    // `record.abortController` holds, and the spawn's has long settled — so a
    // stop from `/agents` or the caller's Esc would mark the record stopped
    // while the resumed prompt ran on to completion.
    const abortController = new AbortController();
    record.abortController = abortController;
    this.armParentAbort(record, signal);
    // `addEventListener` never fires on a signal that is already aborted, and
    // the runner skips the prompt only when ITS signal is — stop now, so that
    // holds for a resume issued on a call that was cancelled first.
    if (signal?.aborted) this.abort(id);
    // Stopped before the prompt was issued: nothing will run here, so the
    // resume must not leave children it never owned behind (local contract).
    if (this.getRecord(id)?.status === "stopped") {
      this.abortOwnedChildren(id);
      this.detachParentAbort(record);
      return record;
    }

    // `record.promise` is the in-flight run's, as on every other path: left on
    // the spawn's settled promise, `waitForAll` spins on it without yielding
    // and `get_subagent_result` with `wait` returns mid-run. Cleanup runs
    // before it resolves, so no waiter wakes with the turn's children alive.
    const session = record.session;
    // An own `maxTurns: undefined` is a resolved-unlimited caller, not an
    // absent override. Pass 0 so the runner does not fall back to the type
    // or project default; an absent property keeps the spawned fallback.
    const hasExplicitMaxTurns = options !== undefined && Object.hasOwn(options, "maxTurns");
    const maxTurns = hasExplicitMaxTurns ? options?.maxTurns ?? 0 : record.invocation?.maxTurns;
    const run = (async () => {
      try {
        this.settleOutcome(record, await resumeAgent(session, prompt, {
          type: record.type,
          children: { manager: this, parentAgentId: id },
          maxTurns,
          onTurnEnd: options?.onTurnEnd,
          onToolActivity: (activity) => {
            if (activity.type === "end") record.toolUses++;
            options?.onToolActivity?.(activity);
          },
          onAssistantUsage: (usage, observed) => {
            addUsage(record.lifetimeUsage, usage);
            addUsage(record.ownUsage, usage);
            this.onUsage?.(record, usage, observed);
            options?.onAssistantUsage?.(usage);
          },
          onCompaction: (info) => {
            record.compactionCount++;
            this.onCompact?.(record, info);
            options?.onCompaction?.(info);
          },
          signal: abortController.signal,
        }));
      } catch (err) {
        this.failResume(record, err);
      }
      this.detachParentAbort(record);

      // Same contract as the spawn settle paths: the resumed turn waited for
      // its children unless it was cut short, and none may outlive it —
      // nothing else can reach them.
      this.abortOwnedChildren(id);
      return record.result ?? "";
    })();
    // Tracked like a spawn's run: `isSettling`/`waitForSettled` and the nested
    // slot count read this set, so an untracked resume would report the agent
    // settled while its turn was still running.
    this.trackRun(record, run);
    await run;

    return record;
  }

  /**
   * Write a run's outcome onto its record — a spawn's or a resume's, with one
   * precedence: an external stop keeps "stopped"; a hard abort (turn limit +
   * grace) is "aborted"; a failed final turn (a provider error pi resolved
   * instead of rejecting, #144) is an "error", not a completion with an empty
   * or stale result; otherwise "steered" or "completed". The run's text stays
   * available in every case.
   */
  private settleOutcome(
    record: AgentRecord,
    { text, failure, aborted, steered }: Awaited<ReturnType<typeof resumeAgent>>,
  ): void {
    if (record.status !== "stopped") {
      if (aborted) {
        record.status = "aborted";
      } else if (failure) {
        record.status = "error";
        record.error = failure;
      } else {
        record.status = steered ? "steered" : "completed";
      }
    }
    record.result = text;
    record.completedAt ??= Date.now();
  }

  /** A resume whose runner rejected: an error, unless an external stop got there first. */
  private failResume(record: AgentRecord, err: unknown): void {
    if (record.status !== "stopped") {
      record.status = "error";
      record.error = err instanceof Error ? err.message : String(err);
    }
    record.completedAt ??= Date.now();
  }

  /**
   * Start a background resume run: detached, settling and notifying like
   * startAgent's background path. Invoked immediately, or from drainQueue when
   * a concurrency slot frees. The session already exists (resume reuses it), so
   * there is no onSessionCreated to hang per-run wiring off — callers use
   * `options.onStarted`, which fires on both the immediate and the drained path.
   */
  private startResume(
    id: string,
    record: AgentRecord,
    prompt: string,
    parentSignal: AbortSignal | undefined,
    options: ResumeOptions,
  ) {
    if (!record.session) return;
    if (parentSignal?.aborted) {
      record.status = "stopped";
      record.completedAt = Date.now();
      return;
    }

    record.status = "running";
    record.startedAt = Date.now();
    if (occupiesPoolSlot(record)) this.runningBackground++;
    this.onStart?.(record);

    // Fresh abort controller so /agents stop and steering target THIS run rather
    // than the previous one's settled controller.
    const abortController = new AbortController();
    record.abortController = abortController;
    // Optional, and NOT what the Agent tool passes for a detached resume: a
    // parent signal aborts on the parent's own interrupt (user Esc), which is
    // right for a foreground run whose result the caller is awaiting, and wrong
    // for a detached one — background spawns omit it for exactly this reason.
    let detachParentSignal: (() => void) | undefined;
    if (parentSignal) {
      const onParentAbort = () => this.abort(id);
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
      detachParentSignal = () => parentSignal.removeEventListener("abort", onParentAbort);
    }

    // Per-run side effects (output streaming) — see ResumeOptions.onStarted.
    // After the record is in its running shape, before the run is kicked off.
    try { options.onStarted?.(); } catch { /* ignore caller wiring errors */ }

    const settle = () => {
      detachParentSignal?.();
      detachParentSignal = undefined;
      // Final flush of streaming output file
      if (record.outputCleanup) {
        try { record.outputCleanup(); } catch { /* ignore */ }
        record.outputCleanup = undefined;
      }
      // Children of a resumed turn cut short must not outlive it.
      this.abortOwnedChildren(id);
      if (occupiesPoolSlot(record)) this.runningBackground--;
      try { this.onComplete?.(record); } catch { /* ignore completion side-effect errors */ }
      this.drainQueue();
    };

    const maxTurns = Object.hasOwn(options, "maxTurns") ? options.maxTurns ?? 0 : record.invocation?.maxTurns;
    const promise = resumeAgent(record.session, prompt, {
      type: record.type,
      children: { manager: this, parentAgentId: id },
      maxTurns,
      onTurnEnd: options.onTurnEnd,
      onToolActivity: (activity) => {
        if (activity.type === "end") record.toolUses++;
        options.onToolActivity?.(activity);
      },
      onAssistantUsage: (usage, observed) => {
        addUsage(record.lifetimeUsage, usage);
        addUsage(record.ownUsage, usage);
        this.onUsage?.(record, usage, observed);
        options.onAssistantUsage?.(usage);
      },
      onCompaction: (info) => {
        record.compactionCount++;
        this.onCompact?.(record, info);
        options.onCompaction?.(info);
      },
      signal: abortController.signal,
    })
      .then((outcome) => {
        this.settleOutcome(record, outcome);
        settle();
        return outcome.text;
      })
      .catch((err) => {
        this.failResume(record, err);
        settle();
        return "";
      });

    this.trackRun(record, promise);
  }

  /**
   * Send a steering message to an agent from the UI (mirrors the steer_subagent
   * tool). A live session delivers it now — it interrupts the agent after its
   * current tool execution and appears as a user message. If the session isn't
   * ready yet, the message is queued on `pendingSteers` and flushed when the
   * session is created. Returns false if the agent can't accept steering
   * (unknown id, or no longer running/queued). Fires `onSteered` on either
   * accepted path, so the UI viewers, an `@handle` and the RPC all report
   * the steer the same way without each emitting by hand. The steer tools
   * bypass this method because they await delivery.
   */
  steer(id: string, message: string): boolean {
    const record = this.agents.get(id);
    if (!record) return false;
    if (record.status !== "running" && record.status !== "queued") return false;
    if (record.session) {
      record.session.steer(message).catch(() => {});
    } else {
      if (!record.pendingSteers) record.pendingSteers = [];
      record.pendingSteers.push(message);
    }
    this.onSteered?.(record, message);
    return true;
  }

  getRecord(id: string): AgentRecord | undefined {
    return this.agents.get(id);
  }

  /** Handles already in use, so a fresh spawn can pick an unclaimed one. */
  private takenHandles(): Set<string> {
    const taken = new Set<string>();
    for (const record of this.agents.values()) {
      if (record.handle) taken.add(record.handle);
      if (record.alias) taken.add(record.alias);
    }
    // Tombstones hold their names too: an evicted `@explore` is still
    // resurrectable, so a later Explore must become `explore-2` rather than
    // shadowing a conversation the user can still reach.
    for (const entry of this.tombstones.values()) {
      taken.add(entry.handle);
      if (entry.alias) taken.add(entry.alias);
    }
    return taken;
  }

  /**
   * `name`, if a reopened agent can take it back. Within one activation that is
   * always so — tombstoned names are never allocated (`takenHandles`) — but a
   * resume after a reload reopens from the session's saved record, with no
   * tombstone holding the name, so a fresh agent may have taken it since. A
   * name held by a live record, or by another agent's tombstone, stays with
   * its holder and the reopened agent gets a fresh one.
   *
   * `id` is the agent being reopened, when it keeps its own: its tombstone is
   * the one holding the name, legitimately. The `@handle` path keeps no id and
   * reopens exactly the tombstone that holds the name, so it skips that check.
   */
  private reclaimable(name: string | undefined, id: string | undefined): string | undefined {
    if (name === undefined) return undefined;
    for (const record of this.agents.values()) {
      if (record.handle === name || record.alias === name) return undefined;
    }
    if (id !== undefined) {
      for (const entry of this.tombstones.values()) {
        if (entry.id !== id && (entry.handle === name || entry.alias === name)) return undefined;
      }
    }
    return name;
  }

  /**
   * Resolve an `@name` from the prompt. Matches a top-level agent's handle
   * case-insensitively, preferring one that can still be steered and otherwise
   * the most recently started (which is the one a resume should continue), then
   * falls back to an exact agent id so `@<agentId>` works too.
   */
  resolveMention(name: string): MentionResolution | undefined {
    const wanted = name.toLowerCase();
    let fallback: AgentRecord | undefined;
    for (const record of this.agents.values()) {
      if (record.parentAgentId !== undefined) continue;
      // Handle and alias share one namespace, so at most one agent answers a
      // name and it makes no difference which of the two matched.
      if (record.handle?.toLowerCase() !== wanted && record.alias?.toLowerCase() !== wanted) continue;
      if (record.status === "running" || record.status === "queued") return { kind: "live", record };
      if (!fallback || record.startedAt > fallback.startedAt) fallback = record;
    }
    if (fallback) return { kind: "live", record: fallback };
    const byId = this.agents.get(name);
    if (byId?.parentAgentId === undefined && byId !== undefined) return { kind: "live", record: byId };
    // Only once nothing live answers: a tombstone is a conversation to reopen,
    // and reopening one while its record still exists would fork the session.
    for (const entry of this.tombstones.values()) {
      if (entry.handle.toLowerCase() === wanted || entry.alias?.toLowerCase() === wanted || entry.id === name) {
        return { kind: "tombstone", entry };
      }
    }
    return undefined;
  }

  /**
   * Forget an evicted agent, by handle. For the case where its session file has
   * gone: the entry can then only ever fail, while still holding the name
   * against the type that would otherwise start a fresh agent under it.
   *
   * A *successful* resume does not drop its tombstone — the live record it
   * creates already wins in `resolveMention`, and overwrites the entry in place
   * when it is itself evicted.
   */
  dropTombstone(handle: string): void {
    this.tombstones.delete(handle);
  }

  /** Evicted agents whose conversation can still be reopened, newest first. */
  listTombstones(): AgentTombstone[] {
    return [...this.tombstones.values()].sort((a, b) => b.completedAt - a.completedAt);
  }

  /**
   * Re-import child handles recorded in a quota-guard checkpoint, so a child that
   * was interrupted stays addressable by `@handle` once the guard is restored.
   *
   * Retention, not hydration: no session is opened, nothing is spawned, no prompt
   * is sent and no completion is replayed — a reopened child starts from a new
   * turn or not at all. An entry is skipped when its transcript is gone (the
   * mention could only ever fail, while still holding the name against a fresh
   * agent of that type) or when its handle is already live or tombstoned
   * (adopting it would shadow a conversation the operator can already reach).
   */
  adoptTombstones(entries: readonly AgentTombstone[]): { adopted: number; skipped: number } {
    let adopted = 0;
    let skipped = 0;
    for (const entry of entries) {
      // Both names share one namespace, so an alias collision shadows a conversation just as a handle
      // collision would - the mention would resolve to whichever the manager already had.
      const taken = this.takenHandles();
      if (!entry.handle || !entry.sessionFile || taken.has(entry.handle)
        || (entry.alias !== undefined && taken.has(entry.alias)) || !isExistingFile(entry.sessionFile)) {
        skipped++;
        continue;
      }
      this.tombstones.set(entry.handle, {
        handle: entry.handle,
        alias: entry.alias,
        id: entry.id,
        type: entry.type,
        description: entry.description,
        sessionFile: entry.sessionFile,
        completedAt: entry.completedAt,
        worktreeLost: entry.worktreeLost || undefined,
      });
      adopted++;
    }
    // The same bound `tombstone()` applies: an adopted set must not be able to
    // outgrow what a long session accumulates on its own. An entry evicted
    // immediately is reported as skipped, not adopted - it is not addressable.
    while (this.tombstones.size > MAX_TOMBSTONES) {
      const oldest = [...this.tombstones.values()].reduce((a, b) => (a.completedAt <= b.completedAt ? a : b));
      this.tombstones.delete(oldest.handle);
      if (entries.some(entry => entry.handle === oldest.handle)) {
        adopted--;
        skipped++;
      }
    }
    return { adopted, skipped };
  }

  /**
   * Children a checkpoint can keep addressable: evicted conversations plus the
   * top-level agents that are still in memory, because an interrupted child is
   * an ordinary record at pause time, not a tombstone yet. Most recent first and
   * already deduplicated by handle; checkpoints cap what they store.
   */
  listReopenableChildren(limit: number): AgentTombstone[] {
    const seen = new Set<string>();
    const out: AgentTombstone[] = [];
    const push = (entry: AgentTombstone) => {
      if (seen.has(entry.handle)) return;
      seen.add(entry.handle);
      out.push(entry);
    };
    for (const entry of [...this.tombstones.values()].sort((a, b) => b.completedAt - a.completedAt)) push(entry);
    for (const record of this.listAgents()) {
      if (record.parentAgentId !== undefined) continue;
      if (!record.handle || !record.sessionFile || record.status === "queued") continue;
      push({
        handle: record.handle,
        ...(record.alias !== undefined ? { alias: record.alias } : {}),
        id: record.id,
        type: record.type,
        description: record.description,
        sessionFile: record.sessionFile,
        completedAt: record.completedAt ?? record.startedAt,
        worktreeLost: worktreeLost(record) || undefined,
      });
    }
    return out.slice(0, Math.max(0, limit));
  }

  listAgents(): AgentRecord[] {
    return [...this.agents.values()].sort(
      (a, b) => b.startedAt - a.startedAt,
    );
  }

  abort(id: string): boolean {
    const record = this.agents.get(id);
    if (!record) return false;

    // Remove from queue if queued. No decrement — the slot was never taken —
    // and no onComplete, matching what a queued background abort has always
    // done; a blocking caller learns of the stop from its own tool result.
    if (record.status === "queued") {
      this.dequeue(q => q.id === id);
      record.status = "stopped";
      record.completedAt = Date.now();
      return true;
    }

    if (record.status !== "running") return false;
    record.abortController?.abort();
    record.status = "stopped";
    record.completedAt = Date.now();
    return true;
  }

  private trackShutdown(shutdown: Promise<void>): void {
    this.pendingShutdowns.add(shutdown);
    void shutdown.finally(() => this.pendingShutdowns.delete(shutdown)).catch(() => {});
  }

  /** Dispose a record's session and remove it from the map. */
  private removeRecord(id: string, record: AgentRecord): void {
    this.tombstone(record);
    const session = record.session;
    const release = record.lifecycleRelease;
    // Detached before the shutdown starts, so the record leaves the map at once and
    // nothing can observe a session that is half torn down.
    record.session = undefined;
    record.lifecycleRelease = undefined;
    this.agents.delete(id);
    // A failed startup keeps its (rejected) entry so a late awaitStartup still
    // sees it; drop it with the record so the map can't grow unbounded.
    this.startups.delete(id);
    // Fire-and-forget is right here and only here: this runs from the 60s cleanup timer
    // and from `clearCompleted()` on session boundaries, with the process staying alive,
    // so handlers get their full window. The quit path awaits instead — see dispose().
    this.trackShutdown(shutdownChildSession(session, release));
  }

  /**
   * Preserve enough of a departing record for `@handle` to reopen its
   * conversation later. Nothing to keep unless it has both a handle to be
   * addressed by and a session file to reopen — an in-memory session leaves no
   * transcript, so the mention would have nothing to continue from.
   */
  private tombstone(record: AgentRecord): void {
    if (!record.handle || !record.sessionFile) return;
    this.tombstones.set(record.handle, {
      handle: record.handle,
      alias: record.alias,
      id: record.id,
      type: record.type,
      description: record.description,
      sessionFile: record.sessionFile,
      completedAt: record.completedAt ?? Date.now(),
      worktreeLost: worktreeLost(record) || undefined,
    });
    // Bound the memory a long session can accumulate. Oldest first, since the
    // agent someone still wants to reach is the one they used most recently.
    while (this.tombstones.size > MAX_TOMBSTONES) {
      const oldest = [...this.tombstones.values()].reduce((a, b) => (a.completedAt <= b.completedAt ? a : b));
      this.tombstones.delete(oldest.handle);
    }
  }

  private cleanup() {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [id, record] of this.agents) {
      if (record.status === "running" || record.status === "queued") continue;
      // A nested child runs in memory, so eviction is final, and its parent is
      // its only reader. Keep it while the parent stays; if the parent is gone,
      // reap it regardless of age so no nested orphan survives the sweep.
      if (record.parentAgentId !== undefined) {
        if (this.agents.has(record.parentAgentId)) continue;
        this.removeRecord(id, record);
        continue;
      }
      if ((record.completedAt ?? 0) >= cutoff) continue;
      this.removeRecord(id, record);
    }
  }

  /**
   * Remove all completed/stopped/errored records immediately.
   * Called on session start/switch so tasks from a prior session don't persist.
   * Pass skipUnconsumed=true to preserve records the LLM hasn't read yet
   * (resultConsumed=false) — they will be evicted by the 10-minute cleanup timer instead
   * (a nested child, once its parent is gone).
   * An unread nested child is spared only while its parent stays: the parent
   * is its only reader (collecting it, or the runner's drain, marks it read).
   */
  clearCompleted(skipUnconsumed = false): void {
    for (const [id, record] of this.agents) {
      if (record.status === "running" || record.status === "queued") continue;
      if (skipUnconsumed && !record.resultConsumed) continue;
      this.removeRecord(id, record);
    }
    // One pass reaches grandchildren too: the map is in spawn order, so a
    // parent is visited, and removed, before its children.
    for (const [id, record] of this.agents) {
      if (record.status === "running" || record.status === "queued") continue;
      if (record.parentAgentId === undefined || this.agents.has(record.parentAgentId)) continue;
      this.removeRecord(id, record);
    }
    // Unconditional: both callers are session boundaries (`session_start` and
    // `session_before_switch`), and `skipUnconsumed` only spares records whose
    // results the LLM has yet to read — it does not make the sweep partial in
    // the sense that matters here. A new session means new handles, or
    // `@explore` would silently reach an agent the user never started. Claude
    // Code resets its registry on `/clear` for the same reason.
    this.tombstones.clear();
  }

  /** IDs of top-level agents still running, queued, or unwinding after settle. */
  pendingTopLevelIds(): string[] {
    const ids: string[] = [];
    for (const r of this.agents.values()) {
      if (r.parentAgentId !== undefined || r.workflowId !== undefined) continue;
      if (
        r.status === "running" ||
        r.status === "queued" ||
        this.startups.has(r.id) ||
        (r.promise !== undefined && this.unsettled.has(r.promise))
      ) ids.push(r.id);
    }
    return ids;
  }

  /** Count top-level agents still running, queued, or unwinding after settle. */
  pendingTopLevelCount(): number {
    return this.pendingTopLevelIds().length;
  }

  /** Whether any run is still running/queued or unwinding through settle-tail cleanup. */
  hasPendingWork(): boolean {
    return [...this.agents.values()].some(r =>
      r.status === "running" ||
      r.status === "queued" ||
      this.startups.has(r.id) ||
      (r.promise !== undefined && this.unsettled.has(r.promise)),
    );
  }

  /** Whether any agents are still running or queued by status. */
  hasRunning(): boolean {
    return [...this.agents.values()].some(
      r => r.status === "running" || r.status === "queued",
    );
  }

  /** Abort all running and queued agents immediately. */
  abortAll(): number {
    let count = 0;
    // Clear queued agents first
    for (const queued of this.queue) {
      const record = this.agents.get(queued.id);
      if (record) {
        record.status = "stopped";
        record.completedAt = Date.now();
        count++;
      }
    }
    this.dequeue(() => true);
    // Abort running agents
    for (const record of this.agents.values()) {
      if (record.status === "running") {
        record.abortController?.abort();
        record.status = "stopped";
        record.completedAt = Date.now();
        count++;
      }
    }
    return count;
  }

  /**
   * Resolve once `id`'s run and the runs of every agent it owns, directly or
   * transitively, have settled — true then, or false if `timeoutMs` passes
   * first. Unlike `waitForAll`, it reads promises, not status: `abort()` marks
   * a record "stopped" at once, while a tool call that ignores the signal can
   * still be running, and only the promise says when it is not (#443).
   *
   * Loops until a pass finds nothing unsettled: a descendant can be spawned,
   * and a record resumed with a new promise, while the tree unwinds.
   */
  async waitForSettled(id: string, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
    const settled = (async () => {
      for (let pending = this.unsettledInTree(id); pending.length > 0; pending = this.unsettledInTree(id)) {
        await Promise.allSettled(pending);
      }
      return true;
    })();
    try {
      return await Promise.race([settled, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Whether anything in `id`'s tree — the agent itself or an agent it owns,
   * transitively — is still starting up or running, whatever its status says.
   * A stopped agent reads true until the tool call that ignored the abort ends.
   */
  isSettling(id: string): boolean {
    return this.unsettledInTree(id).length > 0;
  }

  /** The startups and runs in `id`'s tree that have not settled yet. */
  private unsettledInTree(id: string): Promise<unknown>[] {
    const pending: Promise<unknown>[] = [];
    for (const record of this.agents.values()) {
      if (!this.isInTree(record, id)) continue;
      const startup = this.startups.get(record.id);
      if (startup) pending.push(startup);
      if (record.promise && this.unsettled.has(record.promise)) pending.push(record.promise);
    }
    return pending;
  }

  /** Set `record.promise`, and track it in `unsettled` until it settles. */
  private trackRun(record: AgentRecord, promise: Promise<string>): void {
    record.promise = promise;
    this.unsettled.add(promise);
    const done = () => { this.unsettled.delete(promise); };
    promise.then(done, done);
  }

  /** Whether `record` is `rootId` itself or one of the agents it owns. */
  private isInTree(record: AgentRecord, rootId: string): boolean {
    for (let r: AgentRecord | undefined = record; r; r = r.parentAgentId ? this.agents.get(r.parentAgentId) : undefined) {
      if (r.id === rootId) return true;
    }
    return false;
  }

  /** Wait for all running/queued agents and their settle-tail cleanup to finish. */
  async waitForAll(): Promise<void> {
    // Loop because drainQueue respects the concurrency limit — as running
    // agents finish they start queued ones, which need awaiting too.  Read the
    // unsettled promise set, not just status: settleOutcome can mark a run
    // completed before worktree cleanup and onComplete still need to finish.
    while (true) {
      this.drainQueue();
      const pending: Promise<unknown>[] = [];
      for (const record of this.agents.values()) {
        const startup = this.startups.get(record.id);
        if (startup) pending.push(startup);
        if (record.promise && this.unsettled.has(record.promise)) pending.push(record.promise);
      }
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }

  /**
   * @param pi - Needed to run `git worktree prune`, which is async now and so
   *   cannot be reached through a stored spawn argument at shutdown. Omitting
   *   it (tests, teardown of a manager that never spawned) skips the prune.
   */
  async dispose(pi?: ExtensionAPI): Promise<void> {
    this.childConfirmations.dispose();
    clearInterval(this.cleanupInterval);
    // Clear queue — via dequeue, so anyone blocked in spawnAndWait is woken
    // rather than left awaiting a gate nothing will ever resolve.
    this.dequeue(() => true);
    const records = [...this.agents.values()];
    const sessions = records.map(record => record.session);
    this.agents.clear();
    this.startups.clear();
    if (pi) {
      // Prune any orphaned git worktrees (crash recovery). Detached: dispose runs
      // on the shutdown path, which cannot wait for git. Started before the awaited
      // shutdown below rather than after it, so the git calls have that window to
      // finish in instead of racing the process exit that follows.
      const prune = (repo: string) => { pruneWorktrees(pi, repo).catch(() => {}); };
      prune(process.cwd());
      // Also prune repos that caller-supplied cwds created worktrees in — a clean
      // exit with in-flight agents would otherwise leave stale registrations there.
      for (const repo of this.worktreeRepos) prune(repo);
    }
    // Awaited, unlike the eviction path: pi awaits this extension's `session_shutdown`
    // handler and the process exits right after it returns, so anything left unawaited
    // here never runs at all. Bounded — each call carries its own ceiling, concurrently.
    await Promise.all([
      ...this.pendingShutdowns,
      ...sessions.map((session, index) => shutdownChildSession(session, records[index]?.lifecycleRelease)),
    ]);
  }
}
