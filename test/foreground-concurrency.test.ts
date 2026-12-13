// maxConcurrentForeground (#253) — a second, independent concurrency pool for
// agents a caller is blocking on inline (`spawnAndWait`).
//
// pi dispatches a message's tool calls through `Promise.all`, so N blocking
// `Agent` calls in one message have always started at once. This pool bounds
// that. It is OFF by default, and the first test in this file is what keeps it
// off: it fails the moment the default path grows an await, a counter or a
// queue entry.
//
// A blocking spawn past the cap is NOT parked behind the cap: it is charged to
// the background pool instead, so a parallel batch still overlaps. It stays a
// blocking, inline call (isBackground is untouched) and only the slot it
// occupies moves. If the background pool is full too, it queues there.
//
// The hangs are the dangerous failures here, not the assertion failures: a
// queued record has no promise to await, and pi has no tool-execution timeout
// anywhere, so a release() that never fires waits forever. Every test that
// exercises a path out of the queue therefore asserts the waiter RESOLVES.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));

vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
  isWorktreeIsolationEnabled: vi.fn(() => true),
}));

import { runAgent } from "../src/agent-runner.js";
import { createWorktree } from "../src/worktree.js";

const mockPi = {} as any;
const mockCtx = { cwd: "/tmp" } as any;
const mockSession = () => ({ dispose: vi.fn() }) as any;

/** Runs that settle only when their returned resolver is called, keyed by prompt. */
function controllableRuns() {
  const resolvers = new Map<string, () => void>();
  // History, not just the implementation: these tests assert on call COUNTS,
  // and vitest shares the module mock across the file.
  vi.mocked(runAgent).mockClear();
  vi.mocked(runAgent).mockImplementation((_ctx: any, _type: any, prompt: any) =>
    new Promise<any>(resolve => {
      resolvers.set(prompt as string, () => resolve({
        responseText: `${prompt}-result`,
        session: mockSession(),
        aborted: false,
        steered: false,
      }));
    }),
  );
  return resolvers;
}

/** Let queued microtasks (gate resolution, settle handlers) run. */
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

const fg = (manager: AgentManager, prompt: string, options: any = {}) =>
  manager.spawnAndWait(mockPi, mockCtx, "general-purpose", prompt, {
    description: prompt,
    ...options,
  });

const bg = (manager: AgentManager, prompt: string, options: any = {}) =>
  manager.spawn(mockPi, mockCtx, "general-purpose", prompt, {
    description: prompt,
    isBackground: true,
    ...options,
  });

/** The record a spawn created, before it has necessarily started. */
const recordFor = (manager: AgentManager, prompt: string) =>
  manager.listAgents().find(a => a.description === prompt)!;

/** The two pool counters, which are otherwise only observable indirectly. */
const poolCounts = (manager: AgentManager) => ({
  foreground: (manager as any).runningForeground as number,
  background: (manager as any).runningBackground as number,
});

describe("maxConcurrentForeground", () => {
  let manager: AgentManager;

  beforeEach(() => {
    vi.mocked(runAgent).mockClear();
  });

  afterEach(() => {
    manager?.dispose();
    vi.mocked(createWorktree).mockReset();
  });

  // The governing constraint: a user who never sets this must see exactly the
  // behaviour that shipped before it existed.
  it("is unlimited by default, and the default path stays synchronous", () => {
    controllableRuns();
    manager = new AgentManager();

    expect(manager.getMaxConcurrentForeground()).toBe(0);

    void fg(manager, "a");
    void fg(manager, "b");
    void fg(manager, "c");

    // Synchronously — not after a flush. A gate, a counter check that awaits,
    // or a queue entry would all defer at least one of these. (The `> 0` guard
    // inside poolFor is deliberately NOT pinned here: it is a belt-and-braces
    // optimisation with no observable effect, since an unlimited pool always
    // reports room anyway.)
    expect(runAgent).toHaveBeenCalledTimes(3);
    for (const p of ["a", "b", "c"]) expect(recordFor(manager, p).status).toBe("running");
  });

  it("charges a single blocking spawn to the foreground pool", async () => {
    const resolvers = controllableRuns();
    manager = new AgentManager();
    manager.setMaxConcurrentForeground(1);

    const first = fg(manager, "a");
    expect(recordFor(manager, "a").chargedPool).toBe("foreground");
    expect(poolCounts(manager)).toEqual({ foreground: 1, background: 0 });

    resolvers.get("a")!();
    await first;
    expect(poolCounts(manager)).toEqual({ foreground: 0, background: 0 });
  });

  // The point of the change: a second blocking call in the same message must
  // not wait for the first. It runs on background capacity, still inline.
  it("overlaps two blocking top-level spawns, one foreground and one background", async () => {
    const resolvers = controllableRuns();
    manager = new AgentManager();
    manager.setMaxConcurrentForeground(1);

    const first = fg(manager, "a");
    const second = fg(manager, "b");

    // Both started before either settled.
    expect(runAgent).toHaveBeenCalledTimes(2);
    expect(recordFor(manager, "a").chargedPool).toBe("foreground");
    expect(recordFor(manager, "b").chargedPool).toBe("background");
    expect(poolCounts(manager)).toEqual({ foreground: 1, background: 1 });

    // Still a blocking call: no background flag, no notification, and the
    // caller awaits it inline like any other.
    expect(recordFor(manager, "b").isBackground).toBe(false);
    expect(recordFor(manager, "b").blocking).toBe(true);
    expect(recordFor(manager, "b").status).toBe("running");

    resolvers.get("a")!();
    resolvers.get("b")!();
    await Promise.all([first, second]);
    expect(poolCounts(manager)).toEqual({ foreground: 0, background: 0 });
  });

  it("charges a third blocking spawn to background too, while background has room", () => {
    controllableRuns();
    manager = new AgentManager();
    manager.setMaxConcurrentForeground(1);

    void fg(manager, "a");
    void fg(manager, "b");
    void fg(manager, "c");

    expect(runAgent).toHaveBeenCalledTimes(3);
    expect(poolCounts(manager)).toEqual({ foreground: 1, background: 2 });
    for (const p of ["a", "b", "c"]) expect(recordFor(manager, p).status).toBe("running");
  });

  // Overflow has a home, and when that home is full it queues there and drains
  // FIFO as its slots free.
  it("queues overflow on the background pool when it is saturated, draining FIFO", async () => {
    const resolvers = controllableRuns();
    manager = new AgentManager(undefined, 1); // maxConcurrent = 1
    manager.setMaxConcurrentForeground(1);

    const holder = fg(manager, "holder");
    bg(manager, "bg-holder");
    const second = fg(manager, "b");
    const third = fg(manager, "c");

    expect(recordFor(manager, "holder").chargedPool).toBe("foreground");
    expect(recordFor(manager, "b").status).toBe("queued");
    expect(recordFor(manager, "c").status).toBe("queued");

    resolvers.get("bg-holder")!();
    await flush();
    // FIFO: "b" queued first.
    expect(recordFor(manager, "b").status).toBe("running");
    expect(recordFor(manager, "b").chargedPool).toBe("background");
    expect(recordFor(manager, "c").status).toBe("queued");

    resolvers.get("b")!();
    await second;
    await flush();
    expect(recordFor(manager, "c").status).toBe("running");

    resolvers.get("holder")!();
    resolvers.get("c")!();
    await Promise.all([holder, third]);
  });

  // A blocking overflow queued on background when it was saturated must move
  // into a foreground slot the moment one frees: startAgent recomputes poolFor,
  // so leaving it queued would delay inline work behind background capacity.
  it("moves a background-queued blocking overflow into a freed foreground slot", async () => {
    const resolvers = controllableRuns();
    manager = new AgentManager(undefined, 1); // maxConcurrent = 1
    manager.setMaxConcurrentForeground(1);

    const holder = fg(manager, "holder");
    bg(manager, "bg-holder");
    const overflow = fg(manager, "overflow");

    expect(recordFor(manager, "holder").chargedPool).toBe("foreground");
    expect(recordFor(manager, "bg-holder").chargedPool).toBe("background");
    expect(recordFor(manager, "overflow").status).toBe("queued");
    expect((manager as any).queue.find((e: any) => e.id === recordFor(manager, "overflow").id)?.pool)
      .toBe("background");

    resolvers.get("holder")!();
    await holder;
    await flush();

    expect(recordFor(manager, "overflow").status).toBe("running");
    expect(recordFor(manager, "overflow").chargedPool).toBe("foreground");
    // It moved pools; it did not steal the background holder's slot.
    expect(poolCounts(manager)).toEqual({ foreground: 1, background: 1 });

    resolvers.get("bg-holder")!();
    resolvers.get("overflow")!();
    await overflow;
    await flush();
    expect(poolCounts(manager)).toEqual({ foreground: 0, background: 0 });
  });

  // settleRun releases record.chargedPool. An overflow run that settled the
  // foreground counter instead would free a slot it never held.
  it("releases the background slot, not the foreground one, when overflow settles", async () => {
    const resolvers = controllableRuns();
    manager = new AgentManager(undefined, 2);
    manager.setMaxConcurrentForeground(1);

    void fg(manager, "a"); // foreground
    const overflow = fg(manager, "b"); // background
    void fg(manager, "c"); // background

    resolvers.get("b")!();
    await overflow;
    expect(poolCounts(manager)).toEqual({ foreground: 1, background: 1 });

    // "a" still holds the only foreground slot, so this cannot take it.
    void fg(manager, "d");
    expect(recordFor(manager, "d").chargedPool).toBe("background");

    // Once "a" settles the foreground slot really is free again.
    resolvers.get("a")!();
    await flush();
    void fg(manager, "e");
    expect(recordFor(manager, "e").chargedPool).toBe("foreground");
  });

  // Both counters must come back to zero whichever run settles first; a leak in
  // either direction shows up as the next spawn being charged to the wrong pool.
  for (const order of [["a", "b"], ["b", "a"]] as const) {
    it(`returns both counters to zero when settling ${order[0]} first`, async () => {
      const resolvers = controllableRuns();
      manager = new AgentManager(undefined, 1);
      manager.setMaxConcurrentForeground(1);

      const a = fg(manager, "a"); // foreground
      const b = fg(manager, "b"); // background
      const promises: Record<string, Promise<any>> = { a, b };

      for (const name of order) {
        resolvers.get(name)!();
        await promises[name];
        await flush();
      }
      expect(poolCounts(manager)).toEqual({ foreground: 0, background: 0 });

      // A fresh blocking spawn takes foreground, and a background spawn still
      // finds the background slot (a leak in either counter queues it).
      void fg(manager, "c");
      expect(recordFor(manager, "c").chargedPool).toBe("foreground");
      bg(manager, "bg-next");
      expect(recordFor(manager, "bg-next").status).toBe("running");
    });
  }

  it("starts a bypassQueue spawn at the limit, and still counts its slot", () => {
    controllableRuns();
    manager = new AgentManager(undefined, 1);
    manager.setMaxConcurrentForeground(1);

    void fg(manager, "holder");
    void fg(manager, "scheduled", { bypassQueue: true });
    expect(recordFor(manager, "scheduled").status).toBe("running");
    expect(recordFor(manager, "scheduled").chargedPool).toBe("background");

    // Counted, not invisible: the background pool is now full, so the next
    // ordinary blocking spawn queues.
    void fg(manager, "next");
    expect(recordFor(manager, "next").status).toBe("queued");
  });

  // Detached spawns block nobody, so bounding them buys nothing — and would
  // park a record with no one waiting to release it. README documents RPC
  // spawns as starting immediately whatever isBackground says.
  it("does not queue a detached spawn, even one flagged isBackground: false", () => {
    controllableRuns();
    manager = new AgentManager();
    manager.setMaxConcurrentForeground(1);

    void fg(manager, "holder");
    manager.spawn(mockPi, mockCtx, "general-purpose", "rpc", {
      description: "rpc",
      isBackground: false,
    });

    expect(recordFor(manager, "rpc").status).toBe("running");
  });

  // The deadlock guard. A nested child's parent is blocked AWAITING it, so
  // queueing the child behind its own parent can never make progress. Remove
  // the parentAgentId clause from occupiesForegroundSlot and this test hangs.
  it("never queues a nested child, however full the pool is", async () => {
    controllableRuns();
    manager = new AgentManager();
    manager.setMaxConcurrentForeground(1);

    void fg(manager, "parent");
    expect(recordFor(manager, "parent").status).toBe("running");

    void fg(manager, "child", { parentAgentId: recordFor(manager, "parent").id, depth: 2 });

    expect(recordFor(manager, "child").status).toBe("running");
    expect(runAgent).toHaveBeenCalledTimes(2);
  });

  // A workflow's children go out through `spawnAndWait`, so they are `blocking`
  // too — but the run already caps how many of its agents are in flight, and it
  // is that cap, not the session's, that a fan-out is meant to obey. Charge them
  // here as well and `maxConcurrentForeground: 1` serializes every workflow on
  // the machine, one agent at a time, however wide the script asked to fan out.
  // Same exemption, and the same `isTopLevelAgent` test, as the background pool.
  it("never queues a workflow's children, which the run already bounds", () => {
    controllableRuns();
    manager = new AgentManager(undefined, 1);
    manager.setMaxConcurrentForeground(1);

    void fg(manager, "wf-a", { workflowId: "wf1" });
    void fg(manager, "wf-b", { workflowId: "wf1" });
    void fg(manager, "wf-c", { workflowId: "wf1" });

    expect(recordFor(manager, "wf-a").status).toBe("running");
    expect(recordFor(manager, "wf-b").status).toBe("running");
    expect(recordFor(manager, "wf-c").status).toBe("running");
    expect(runAgent).toHaveBeenCalledTimes(3);

    // The session's own blocking work still takes the foreground slot first,
    // and its overflow queues once the background capacity is gone.
    void fg(manager, "mine-1");
    bg(manager, "bg-holder");
    void fg(manager, "mine-2");
    expect(recordFor(manager, "mine-1").chargedPool).toBe("foreground");
    expect(recordFor(manager, "mine-2").status).toBe("queued");
  });

  // A saturated background pool cannot stop the FIRST blocking spawn from
  // taking the foreground slot; only the overflow has to wait for background
  // capacity.
  it("starts the first blocking spawn even when the background pool is full", () => {
    controllableRuns();
    manager = new AgentManager(undefined, 1);
    manager.setMaxConcurrentForeground(1);

    bg(manager, "bg1");
    bg(manager, "bg2");
    expect(recordFor(manager, "bg1").status).toBe("running");
    expect(recordFor(manager, "bg2").status).toBe("queued"); // background pool full

    void fg(manager, "fg1");
    expect(recordFor(manager, "fg1").status).toBe("running");
    expect(recordFor(manager, "fg1").chargedPool).toBe("foreground");

    // ...while overflow now shares the background pool and waits with it.
    void fg(manager, "fg2");
    expect(recordFor(manager, "fg2").status).toBe("queued");
  });

  describe("cancellation", () => {
    // A rejection here would escape into the caller's tool `execute` and reject
    // pi's Promise.all for the entire tool batch, killing unrelated tool calls.
    it("resolves — never rejects — when a queued agent is aborted", async () => {
      const resolvers = controllableRuns();
      manager = new AgentManager(undefined, 1);
      manager.setMaxConcurrentForeground(1);

      void fg(manager, "holder");
      bg(manager, "bg-holder");
      const queued = fg(manager, "victim");
      const victimId = recordFor(manager, "victim").id;

      expect(manager.abort(victimId)).toBe(true);

      const { record } = await queued;
      expect(record.status).toBe("stopped");
      expect(record.promise).toBeUndefined();
      expect(record.completedAt).toBeDefined();

      // Freeing a slot must not resurrect it.
      resolvers.get("bg-holder")!();
      resolvers.get("holder")!();
      await flush();
      expect(runAgent).toHaveBeenCalledTimes(2); // holder + bg-holder, never victim
    });

    it("releases a queued agent when the caller's signal aborts (Esc)", async () => {
      controllableRuns();
      manager = new AgentManager(undefined, 1);
      manager.setMaxConcurrentForeground(1);

      void fg(manager, "holder");
      bg(manager, "bg-holder");
      const controller = new AbortController();
      const queued = fg(manager, "victim", { signal: controller.signal });
      expect(recordFor(manager, "victim").status).toBe("queued");

      controller.abort();
      expect((await queued).record.status).toBe("stopped");
    });

    // addEventListener never fires on an already-aborted signal, so enqueueing
    // here would wait forever — pi has no tool-execution timeout to bail out.
    it("never enqueues a spawn whose signal is already aborted", async () => {
      controllableRuns();
      manager = new AgentManager(undefined, 1);
      manager.setMaxConcurrentForeground(1);

      void fg(manager, "holder");
      bg(manager, "bg-holder");
      const controller = new AbortController();
      controller.abort();

      const { record } = await fg(manager, "victim", { signal: controller.signal });
      expect(record.status).toBe("stopped");
      expect(runAgent).toHaveBeenCalledTimes(2);
    });

    // The one behaviour change that is NOT gated on the setting. Before the
    // pool, an already-aborted signal was still wired with addEventListener —
    // which never fires — so the agent ran to completion beyond the reach of
    // Esc or /agents. A queued spawn made that reachable often enough to fix;
    // this pins it for the UNQUEUED path too, with the pool off.
    it("stops an immediate spawn whose signal is already aborted, pool off", () => {
      controllableRuns();
      manager = new AgentManager();
      expect(manager.getMaxConcurrentForeground()).toBe(0);

      const controller = new AbortController();
      controller.abort();
      void fg(manager, "doomed", { signal: controller.signal });

      expect(recordFor(manager, "doomed").status).toBe("stopped");
      expect(recordFor(manager, "doomed").abortController?.signal.aborted).toBe(true);
    });

    it("releases queued waiters on abortAll()", async () => {
      controllableRuns();
      manager = new AgentManager(undefined, 1);
      manager.setMaxConcurrentForeground(1);

      void fg(manager, "holder");
      bg(manager, "bg-holder");
      const queued = fg(manager, "victim");

      manager.abortAll();
      expect((await queued).record.status).toBe("stopped");
    });

    // Without this, `afterEach(() => manager.dispose())` turns any failing test
    // in this file into a hung suite instead of a red one.
    it("releases queued waiters on dispose()", async () => {
      controllableRuns();
      manager = new AgentManager(undefined, 1);
      manager.setMaxConcurrentForeground(1);

      void fg(manager, "holder");
      bg(manager, "bg-holder");
      const queued = fg(manager, "victim");

      await manager.dispose();
      await expect(queued).resolves.toBeDefined();
    });
  });

  describe("slot accounting", () => {
    it("frees the foreground slot when a foreground agent fails", async () => {
      const rejectors = new Map<string, (e: unknown) => void>();
      vi.mocked(runAgent).mockImplementation((_c: any, _t: any, prompt: any) =>
        new Promise<any>((_resolve, reject) => { rejectors.set(prompt as string, reject); }),
      );
      manager = new AgentManager(undefined, 1);
      manager.setMaxConcurrentForeground(1);

      const first = fg(manager, "a");
      expect(recordFor(manager, "a").chargedPool).toBe("foreground");

      rejectors.get("a")!(new Error("boom"));
      expect((await first).record.status).toBe("error");

      // The next blocking spawn gets the freed foreground slot, not background.
      void fg(manager, "b");
      expect(recordFor(manager, "b").chargedPool).toBe("foreground");
    });

    // Decrementing in abort() as well as in the settle path is a double-free
    // that permanently lifts the limit. With the foreground counter at -1 both
    // "b" and "c" would take foreground slots; correctly only "b" does.
    it("frees the slot exactly once when a running agent is aborted", async () => {
      const resolvers = controllableRuns();
      manager = new AgentManager(undefined, 1);
      manager.setMaxConcurrentForeground(1);

      const first = fg(manager, "a");
      manager.abort(recordFor(manager, "a").id);
      resolvers.get("a")!(); // the aborted run still settles normally
      await first;

      void fg(manager, "b");
      expect(recordFor(manager, "b").chargedPool).toBe("foreground");
      bg(manager, "bg-holder"); // background capacity now gone
      void fg(manager, "c");
      expect(recordFor(manager, "c").status).toBe("queued");
    });
  });

  // #179: a strict worktree-isolation failure throws out of spawnAndWait on the
  // immediate path. Queue pressure must not silently turn that into a result.
  it("rethrows a drain-time startup failure, and keeps draining", async () => {
    const resolvers = controllableRuns();
    manager = new AgentManager(undefined, 1);
    manager.setMaxConcurrentForeground(1);

    vi.mocked(createWorktree).mockReturnValue(undefined as any);

    const holder = fg(manager, "holder");
    bg(manager, "bg-holder");
    const doomed = fg(manager, "doomed", { isolation: "worktree" });
    // Attach before it can reject, so the drain-time failure is never briefly
    // unhandled.
    const doomedResult = expect(doomed).rejects.toThrow(/worktree/i);
    const after = fg(manager, "after");
    expect(recordFor(manager, "doomed").status).toBe("queued");

    resolvers.get("bg-holder")!();
    await flush();

    await doomedResult;
    expect(recordFor(manager, "doomed").status).toBe("error");
    // The throw above IS the caller's report. Left unconsumed, the record would
    // also nudge the session — the same failure delivered twice, and only for
    // spawns unlucky enough to have queued.
    expect(recordFor(manager, "doomed").resultConsumed).toBe(true);

    // The failure freed nothing, but it also blocked nothing.
    expect(recordFor(manager, "after").status).toBe("running");
    resolvers.get("holder")!();
    resolvers.get("after")!();
    await Promise.all([holder, after]);
  });

  it("stops bounding blocking spawns once the limit is cleared", () => {
    controllableRuns();
    manager = new AgentManager();
    manager.setMaxConcurrentForeground(1);

    void fg(manager, "a");
    expect(recordFor(manager, "a").chargedPool).toBe("foreground");
    manager.setMaxConcurrentForeground(0); // back to unlimited
    // Unlimited means no slot is charged at all, which is the default path.
    void fg(manager, "b");
    expect(recordFor(manager, "b").chargedPool).toBeUndefined();
    expect(runAgent).toHaveBeenCalledTimes(2);
  });

  it("drains background-queued overflow when the background limit is raised", () => {
    controllableRuns();
    manager = new AgentManager(undefined, 1);
    manager.setMaxConcurrentForeground(1);

    void fg(manager, "a");
    void fg(manager, "b");
    void fg(manager, "c");
    expect(runAgent).toHaveBeenCalledTimes(2);
    expect(recordFor(manager, "c").status).toBe("queued");

    manager.setMaxConcurrent(2);
    expect(recordFor(manager, "c").status).toBe("running");
  });

  // The acquire/release pair must agree even though the limit between them is
  // user-editable at runtime (`/agents → Settings`, and applySettings on load).
  // Recomputing the pool at settle time made the release disagree with the
  // acquire in both directions.
  describe("a limit changed mid-run", () => {
    it("releases the slot a cleared limit no longer describes", async () => {
      const resolvers = controllableRuns();
      manager = new AgentManager();
      manager.setMaxConcurrentForeground(1);

      const a = fg(manager, "a");
      manager.setMaxConcurrentForeground(0); // unlimited, while "a" holds a slot
      resolvers.get("a")!();
      await a;
      await flush();

      // The slot must have come back. If it leaked, nothing can ever free it
      // again and every later blocking spawn queues forever.
      manager.setMaxConcurrentForeground(1);
      void fg(manager, "b");
      await flush();
      expect(recordFor(manager, "b").status).toBe("running");
      expect(recordFor(manager, "b").chargedPool).toBe("foreground");
    });

    it("does not release a slot a newly-set limit was never charged", async () => {
      const resolvers = controllableRuns();
      manager = new AgentManager(undefined, 1);

      const a = fg(manager, "a"); // unlimited — takes no slot
      manager.setMaxConcurrentForeground(1);
      bg(manager, "bg-holder"); // background capacity taken
      resolvers.get("a")!();
      await a;
      await flush();

      // The counter must still be 0, not -1: a -1 silently lifts the limit by
      // one, and "c" would then take a foreground slot instead of queueing.
      void fg(manager, "b");
      void fg(manager, "c");
      await flush();
      expect(recordFor(manager, "b").chargedPool).toBe("foreground");
      expect(recordFor(manager, "c").status).toBe("queued");
    });
  });

  it("clamps a negative limit to unlimited rather than to 1", () => {
    controllableRuns();
    manager = new AgentManager();
    manager.setMaxConcurrentForeground(-3);
    expect(manager.getMaxConcurrentForeground()).toBe(0);
  });

  it("counts a queued agent as active, and waitForAll waits it out", async () => {
    const resolvers = controllableRuns();
    manager = new AgentManager(undefined, 1);
    manager.setMaxConcurrentForeground(1);

    void fg(manager, "a");
    bg(manager, "bg-holder");
    void fg(manager, "b");
    expect(recordFor(manager, "b").status).toBe("queued");
    expect(manager.hasRunning()).toBe(true);

    const all = manager.waitForAll();
    resolvers.get("bg-holder")!();
    await flush();
    resolvers.get("a")!();
    resolvers.get("b")!();
    await all;

    expect(recordFor(manager, "b").status).toBe("completed");
  });

  // spawnAndWait used to park this callback on the manager and restore it in a
  // `finally` right after spawn() — which only worked because spawn() reached
  // startAgent() synchronously. A deferred start would fire it into whatever
  // hook happened to be installed at drain time, or into none at all, silently
  // costing the caller its output transcript.
  it("fires each caller's onSpawned hook when its own deferred spawn starts", async () => {
    const resolvers = controllableRuns();
    manager = new AgentManager(undefined, 1);
    manager.setMaxConcurrentForeground(1);

    const firstHook = vi.fn();
    const secondHook = vi.fn();

    const first = manager.spawnAndWait(
      mockPi, mockCtx, "general-purpose", "a", { description: "a" }, firstHook,
    );
    bg(manager, "bg-holder");
    const second = manager.spawnAndWait(
      mockPi, mockCtx, "general-purpose", "b", { description: "b" }, secondHook,
    );

    expect(firstHook).toHaveBeenCalledTimes(1);
    expect(secondHook).not.toHaveBeenCalled();

    resolvers.get("bg-holder")!();
    await flush();

    expect(secondHook).toHaveBeenCalledTimes(1);
    expect(secondHook).toHaveBeenCalledWith(recordFor(manager, "b").id);
    expect(firstHook).toHaveBeenCalledTimes(1);

    resolvers.get("a")!();
    resolvers.get("b")!();
    await Promise.all([first, second]);
  });

  it("reports how many are ahead when a spawn is queued", () => {
    controllableRuns();
    manager = new AgentManager(undefined, 1);
    manager.setMaxConcurrentForeground(1);

    const onQueued = vi.fn();
    void fg(manager, "holder");
    bg(manager, "bg-holder");
    void fg(manager, "b", { onQueued });
    void fg(manager, "c", { onQueued });

    expect(onQueued).toHaveBeenNthCalledWith(1, recordFor(manager, "b").id, 0);
    expect(onQueued).toHaveBeenNthCalledWith(2, recordFor(manager, "c").id, 1);
  });

  // One queue serves every queued entry, so FIFO must hold across a blocking
  // overflow and an ordinary background spawn: the earlier one starts first.
  it("drains the shared queue FIFO across a blocking overflow and a background spawn", async () => {
    const resolvers = controllableRuns();
    manager = new AgentManager(undefined, 1);
    manager.setMaxConcurrentForeground(1);

    void fg(manager, "holder");
    bg(manager, "bg-holder");
    const overflow = fg(manager, "overflow");
    bg(manager, "later");

    expect(recordFor(manager, "overflow").status).toBe("queued");
    expect(recordFor(manager, "later").status).toBe("queued");

    resolvers.get("bg-holder")!();
    await flush();
    expect(recordFor(manager, "overflow").status).toBe("running");
    expect(recordFor(manager, "later").status).toBe("queued");

    resolvers.get("overflow")!();
    await overflow;
    await flush();
    expect(recordFor(manager, "later").status).toBe("running");
  });
});
