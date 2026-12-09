/**
 * provider-pool-rotation-e2e.test.ts — the pool rotates on a REAL 401.
 *
 * The unit suite (test/subagent-model-routing.test.ts) injects `RunResult`
 * failures, so it cannot prove that an upstream error survives the real child
 * session and is classified by the manager rather than being swallowed, retried
 * internally, or reported as a task failure. This drives the real extension, the
 * real `runAgent` path and two faux provider seats that serve the same model id:
 * seat one returns a 401, seat two answers. Both attempts must be recorded and no
 * third attempt may happen.
 *
 * Faux is deliberate — a live 401 is not reproducible without disturbing
 * credentials. `live: false` keeps the pre-publish smoke from swapping a real
 * model in.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentCall,
  agentToolResults,
  type PrintModeRun,
  routeBySession,
  runPrintMode,
} from "./helpers/print-mode-runner.js";

const AUTH_FAILURE = "401 unauthorized: seat rejected the token";

vi.setConfig({ testTimeout: 30_000 });

interface Attempt {
  key: string;
  leg: string;
  outcome: string;
}

describe("provider pool rotation on a real child 401", () => {
  let run: PrintModeRun | undefined;
  let cwd: string | undefined;

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    if (cwd !== undefined) rmSync(cwd, { recursive: true, force: true });
    cwd = undefined;
  });

  it("serves the task from seat two and records both attempts", async () => {
    // The routed model id is the shipped default, so the real route resolves:
    // the primary seat registers as that provider, and the pool names a second.
    cwd = mkdtempSync(join(tmpdir(), "pool-rotation-"));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "subagents.json"),
      JSON.stringify({
        providerPool: { strategy: "fill_first", members: ["commandcode", "github-copilot"] },
        fallbackModel: "none",
      }),
    );

    const bus = createEventBus();
    let completedId: string | undefined;
    bus.on("subagents:completed", (data) => {
      const id = (data as { id?: string }).id;
      if (id !== undefined) completedId = id;
    });

    // The discarded seat's session must be released before the next attempt: a
    // provider retry that leaves it attached leaks its handlers and its
    // permission registration for the life of the process.
    const lifecycle: string[] = [];
    bus.on("subagents:child:session-created", (data) => {
      lifecycle.push(`created:${(data as { sessionId?: string }).sessionId}`);
    });
    bus.on("subagents:child:disposed", (data) => {
      lifecycle.push(`disposed:${(data as { sessionId?: string }).sessionId}`);
    });

    let childCalls = 0;
    run = await runPrintMode({
      eventBus: bus,
      cwd,
      prompt: "Delegate.",
      primaryProvider: "commandcode",
      primaryModelId: "deepseek/deepseek-v4.1-flash",
      extraProviderSeats: ["github-copilot"],
      beforeRun: () => {
        // vitest.config disables routing process-wide; this suite needs it live.
        delete process.env.PI_SUBAGENTS_MODEL_ROUTING;
      },
      respond: routeBySession({
        parentInitial: agentCall({ run_in_background: false, description: "seats", prompt: "Work." }),
        parentFinal: "parent done",
        subagent: () => {
          childCalls++;
          if (childCalls === 1) {
            return fauxAssistantMessage([], { stopReason: "error", errorMessage: AUTH_FAILURE });
          }
          return "SEAT_TWO_SERVED";
        },
      }),
      live: false,
    });

    const toolResult = agentToolResults(run.parentSession).join("\n");
    expect(toolResult).toContain("SEAT_TWO_SERVED");
    // One failed seat, one serving seat — and nothing after the successful one.
    expect(childCalls).toBe(2);

    // The record is what survives a restart, so assert it directly.
    const record = completedId === undefined ? undefined : (run.manager?.getRecord(completedId) as {
      providerRoute?: { attempts?: Attempt[]; servedModelKey?: string };
    } | undefined);
    const attempts = record?.providerRoute?.attempts;
    expect(attempts?.map((a) => [a.key, a.leg, a.outcome])).toEqual([
      ["commandcode/deepseek/deepseek-v4.1-flash", "pool", "provider-error"],
      ["github-copilot/deepseek/deepseek-v4.1-flash", "pool", "success"],
    ]);
    expect(record?.providerRoute?.servedModelKey).toBe("github-copilot/deepseek/deepseek-v4.1-flash");

    // Two sessions, and the first is disposed strictly before the second is announced.
    const created = lifecycle.filter(entry => entry.startsWith("created:"));
    expect(created).toHaveLength(2);
    const firstSession = created[0]!.slice("created:".length);
    const secondCreated = lifecycle.indexOf(created[1]!);
    const firstDisposed = lifecycle.indexOf(`disposed:${firstSession}`);
    expect(firstDisposed).toBeGreaterThan(-1);
    expect(firstDisposed).toBeLessThan(secondCreated);
  });
});
