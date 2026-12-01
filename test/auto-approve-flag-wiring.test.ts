/**
 * auto-approve-flag-wiring.test.ts — proves pi-subagents does NOT register the
 * permission extension's `auto-approve` flag (a duplicate declaration is a
 * fatal load conflict in pi's resource loader) and instead reads the same
 * boolean from argv, which is where the host parses it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import subagentsExtension, { AUTO_APPROVE_FLAG, autoApproveRequested } from "../src/index.js";

function makePi() {
  const lifecycle = new Map<string, any>();
  const pi = {
    registerMessageRenderer: vi.fn(),
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(() => true),
    on: vi.fn((event: string, handler: any) => lifecycle.set(event, handler)),
    events: { emit: vi.fn(), on: vi.fn(() => vi.fn()) },
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
  } as any;
  return { pi, lifecycle };
}

function ctx() {
  return {
    hasUI: true,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn(), onTerminalInput: vi.fn(() => vi.fn()) },
    cwd: "/tmp",
    model: undefined,
    modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
    sessionManager: { getSessionId: vi.fn(() => undefined), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent"),
  } as any;
}

describe("auto-approve flag wiring", () => {
  afterEach(() => {
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    vi.restoreAllMocks();
  });

  it("never declares the permission extension's flag", () => {
    const { pi } = makePi();
    subagentsExtension(pi);

    expect(AUTO_APPROVE_FLAG).toBe("auto-approve");
    expect(pi.registerFlag).not.toHaveBeenCalledWith("auto-approve", expect.anything());
  });

  it("does not ask pi.getFlag for a flag this extension cannot own", async () => {
    const { pi, lifecycle } = makePi();
    subagentsExtension(pi);

    await lifecycle.get("session_start")({}, ctx());

    expect(pi.getFlag).not.toHaveBeenCalledWith("auto-approve");
  });

  it("reads the boolean from argv, where the host parses it", () => {
    expect(autoApproveRequested(["node", "pi"])).toBe(false);
    expect(autoApproveRequested(["node", "pi", "--auto-approve"])).toBe(true);
    expect(autoApproveRequested(["node", "pi", "prompt", "--auto-approve"])).toBe(true);
    // Boolean flags are presence-only in pi's parser.
    expect(autoApproveRequested(["node", "pi", "--auto-approve=true"])).toBe(true);
    expect(autoApproveRequested(["node", "pi", "--auto-approve=false"])).toBe(true);
    // A different flag that merely shares the prefix is not this flag.
    expect(autoApproveRequested(["node", "pi", "--auto-approve-team"])).toBe(false);
  });

  it("does not read --auto-approve from text after the -- prompt boundary", () => {
    expect(autoApproveRequested(["node", "pi", "--", "--auto-approve"])).toBe(false);
    expect(autoApproveRequested(["node", "pi", "--", "--auto-approve=false"])).toBe(false);
  });

  it("does not consume another option's value as --auto-approve", () => {
    expect(autoApproveRequested(["node", "pi", "--name", "--auto-approve", "prompt"])).toBe(false);
  });
});
