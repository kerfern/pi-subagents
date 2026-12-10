/**
 * auto-approve-flag-wiring.test.ts — proves pi-subagents does NOT register the
 * permission extension's `auto-approve` flag (a duplicate declaration is a
 * fatal load conflict in pi's resource loader) and instead reads the same
 * boolean from argv, which is where the host parses it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import subagentsExtension, { AUTO_APPROVE_FLAG, autoApproveRequested, supportsAgentDirArgVersion } from "../src/index.js";

describe("strict Pi agent-dir version support", () => {
  it("rejects malformed versions and accepts full 1.7+ SemVer", () => {
    expect(supportsAgentDirArgVersion("1.6.0")).toBe(false);
    expect(supportsAgentDirArgVersion("1.7oops")).toBe(false);
    expect(supportsAgentDirArgVersion("1.6e2.0")).toBe(false);
    expect(supportsAgentDirArgVersion("1.07.0")).toBe(false);
    expect(supportsAgentDirArgVersion("1.7.0-01")).toBe(false);
    expect(supportsAgentDirArgVersion(" 1.7.0")).toBe(false);
    expect(supportsAgentDirArgVersion("1.7.0")).toBe(true);
    expect(supportsAgentDirArgVersion("1.8.0-beta.1")).toBe(true);
  });
});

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
    delete process.env.PI_JEV_AGENT_DIR_PREPROCESS;
    delete (globalThis as any)[Symbol.for("pi-jev-agent-dir-preprocess")];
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

  it("strips --agent-dir value pairs before parsing approval on Pi 1.7+", () => {
    (globalThis as any)[Symbol.for("pi-jev-agent-dir-preprocess")] = true;

    expect(
      autoApproveRequested([
        "node",
        "pi",
        "--name",
        "--agent-dir",
        "--auto-approve=true",
        "prompt",
      ]),
    ).toBe(false);

    expect(
      autoApproveRequested([
        "node",
        "pi",
        "--name",
        "--agent-dir",
        "/tmp/pi-agent",
        "--auto-approve=true",
        "prompt",
      ]),
    ).toBe(false);

    expect(
      autoApproveRequested([
        "node",
        "pi",
        "prompt",
        "--agent-dir",
        "--",
        "--auto-approve=true",
      ]),
    ).toBe(true);

    expect(
      autoApproveRequested([
        "node",
        "pi",
        "--agent-dir",
        "--",
        "--agent-dir",
        "/tmp/pi-agent",
        "--auto-approve=true",
        "--",
        "prompt",
      ]),
    ).toBe(true);

    expect(
      autoApproveRequested([
        "node",
        "pi",
        "--agent-dir",
        "--",
        "--",
        "--auto-approve=true",
        "prompt",
      ]),
    ).toBe(false);

    delete (globalThis as any)[Symbol.for("pi-jev-agent-dir-preprocess")];
    expect(
      autoApproveRequested([
        "node",
        "pi",
        "--name",
        "--agent-dir",
        "--",
        "prompt",
        "--auto-approve=true",
      ]),
    ).toBe(false);

    expect(
      autoApproveRequested([
        "node",
        "pi",
        "--agent-dir",
        "--",
        "--auto-approve=true",
      ]),
    ).toBe(false);
  });

  it("ignores an inherited environment marker", () => {
    delete (globalThis as any)[Symbol.for("pi-jev-agent-dir-preprocess")];
    process.env.PI_JEV_AGENT_DIR_PREPROCESS = "1";
    expect(
      autoApproveRequested([
        "node",
        "pi",
        "--name",
        "--agent-dir",
        "--",
        "prompt",
        "--auto-approve=true",
      ]),
    ).toBe(false);
  });
});
