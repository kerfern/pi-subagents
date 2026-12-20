import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadWorktreeSetup,
  prepareWorktree,
  type WorktreeCommandRunner,
  WorktreeSetupError,
  worktreeSetupFor,
} from "../src/worktree-setup.js";

describe("worktree setup", () => {
  let previousAgentDir: string | undefined;
  let globalDir: string;
  let projectDir: string;

  const writeGlobal = (value: unknown): void => {
    writeFileSync(join(globalDir, "subagents.json"), JSON.stringify(value));
  };

  beforeEach(() => {
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    globalDir = mkdtempSync(join(tmpdir(), "pi-wt-setup-global-"));
    projectDir = mkdtempSync(join(tmpdir(), "pi-wt-setup-project-"));
    process.env.PI_CODING_AGENT_DIR = globalDir;
  });

  afterEach(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(globalDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("reads the operator config from the global file only", () => {
    writeGlobal({
      worktreeSetup: {
        projects: [{ root: projectDir, serena: "tracked", dependencies: "none", probes: ["src/a.ts"] }],
      },
    });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(
      join(projectDir, ".pi", "subagents.json"),
      JSON.stringify({ worktreeSetup: { projects: [{ root: tmpdir(), serena: "copy", dependencies: "none" }] } }),
    );

    const config = loadWorktreeSetup(projectDir);
    expect(config?.projects).toHaveLength(1);
    expect(config?.projects[0]?.root).toBe(realpathSync(projectDir));
    expect(worktreeSetupFor(config, projectDir)?.serena).toBe("tracked");
  });

  it("returns undefined when unset", () => {
    expect(loadWorktreeSetup(projectDir)).toBeUndefined();
    writeGlobal({ worktreeSetup: false });
    expect(loadWorktreeSetup(projectDir)).toBeUndefined();
  });

  it.each([
    ["relative root", { projects: [{ root: "relative", serena: "tracked", dependencies: "none" }] }],
    ["unknown key", { projects: [{ root: projectDir, serena: "tracked", dependencies: "none", nope: 1 }] }],
    ["bad serena mode", { projects: [{ root: projectDir, serena: "maybe", dependencies: "none" }] }],
    ["escaping probe", { projects: [{ root: projectDir, serena: "tracked", dependencies: "none", probes: ["../x"] }] }],
    [
      "duplicate root",
      {
        projects: [
          { root: projectDir, serena: "tracked", dependencies: "none" },
          { root: projectDir, serena: "copy", dependencies: "none" },
        ],
      },
    ],
  ])("rejects %s", (_name, value) => {
    writeGlobal({ worktreeSetup: value });
    expect(() => loadWorktreeSetup(projectDir)).toThrow(WorktreeSetupError);
  });

  it("copies the project config and markdown memories, never private state", async () => {
    const source = join(projectDir, "source");
    const worktree = join(projectDir, "worktree");
    mkdirSync(join(source, ".serena", "memories", "nested"), { recursive: true });
    mkdirSync(join(source, ".serena", "cache"), { recursive: true });
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(source, ".serena", "project.yml"), "language_servers:\n- typescript\n");
    writeFileSync(join(source, ".serena", "memories", "core.md"), "core\n");
    writeFileSync(join(source, ".serena", "memories", "nested", "task.md"), "task\n");
    writeFileSync(join(source, ".serena", "cache", "x.bin"), "cache\n");
    writeFileSync(join(source, ".serena", "project.local.yml"), "local\n");
    writeFileSync(join(source, ".serena", "project.yml.bak.1"), "backup\n");

    const result = await prepareWorktree({
      sourceRoot: source,
      worktreeRoot: worktree,
      project: { root: source, serena: "copy", dependencies: "none", probes: [] },
    });

    expect(result).toEqual({ serena: "copied", dependencies: "skipped" });
    expect(existsSync(join(worktree, ".serena", "project.yml"))).toBe(true);
    expect(existsSync(join(worktree, ".serena", "memories", "core.md"))).toBe(true);
    expect(existsSync(join(worktree, ".serena", "memories", "nested", "task.md"))).toBe(true);
    expect(existsSync(join(worktree, ".serena", "cache"))).toBe(false);
    expect(existsSync(join(worktree, ".serena", "project.local.yml"))).toBe(false);
    expect(existsSync(join(worktree, ".serena", "project.yml.bak.1"))).toBe(false);
  });

  it("requires tracked metadata to exist in the checkout", async () => {
    const source = join(projectDir, "source");
    const worktree = join(projectDir, "worktree");
    mkdirSync(source, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    await expect(
      prepareWorktree({
        sourceRoot: source,
        worktreeRoot: worktree,
        project: { root: source, serena: "tracked", dependencies: "none", probes: [] },
      }),
    ).rejects.toThrow(/tracked project.yml missing/);
  });

  it("installs dependencies with the fixed offline argv in the worktree", async () => {
    const source = join(projectDir, "source");
    const worktree = join(projectDir, "worktree");
    mkdirSync(source, { recursive: true });
    mkdirSync(join(worktree, ".serena"), { recursive: true });
    writeFileSync(join(worktree, ".serena", "project.yml"), "language_servers: []\n");
    writeFileSync(join(worktree, "package.json"), "{}\n");
    writeFileSync(join(worktree, "package-lock.json"), "{}\n");
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const runCommand: WorktreeCommandRunner = async (argv, options) => {
      calls.push({ argv, cwd: options.cwd });
      return { code: 0, stdout: "", stderr: "" };
    };

    const result = await prepareWorktree({
      sourceRoot: source,
      worktreeRoot: worktree,
      project: { root: source, serena: "tracked", dependencies: "npm-ci-offline", probes: [] },
      runCommand,
    });

    expect(result.dependencies).toBe("installed");
    expect(calls).toEqual([
      {
        argv: ["npm", "ci", "--offline", "--ignore-scripts", "--include=dev", "--no-audit", "--no-fund"],
        cwd: realpathSync(worktree),
      },
    ]);
  });

  it("fails on a non-zero install and keeps the tail", async () => {
    const source = join(projectDir, "source");
    const worktree = join(projectDir, "worktree");
    mkdirSync(source, { recursive: true });
    mkdirSync(join(worktree, ".serena"), { recursive: true });
    writeFileSync(join(worktree, ".serena", "project.yml"), "language_servers: []\n");
    writeFileSync(join(worktree, "package.json"), "{}\n");
    writeFileSync(join(worktree, "package-lock.json"), "{}\n");

    await expect(
      prepareWorktree({
        sourceRoot: source,
        worktreeRoot: worktree,
        project: { root: source, serena: "tracked", dependencies: "npm-ci-offline", probes: [] },
        runCommand: async () => ({ code: 1, stdout: "", stderr: "npm ERR! offline cache miss" }),
      }),
    ).rejects.toThrow(/npm ci exited 1[\s\S]*offline cache miss/);
  });
});
