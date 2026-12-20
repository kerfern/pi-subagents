/**
 * worktree-setup.ts — per-project preparation of isolated agent worktrees.
 *
 * A worktree is a HEAD copy: ignored local state (`.serena/`, `node_modules/`)
 * does not exist there. Serena therefore starts on an empty project and its
 * language servers never come up. This module seeds exactly the reviewed state
 * a project declares in the GLOBAL `subagents.json`:
 *
 *   "worktreeSetup": {
 *     "projects": [{
 *       "root": "/abs/project",
 *       "serena": "tracked" | "copy",
 *       "dependencies": "none" | "npm-ci-offline",
 *       "probes": ["relative/file.ts"]
 *     }]
 *   }
 *
 * Deliberately operator-only: the value is read straight from the global file,
 * never from merged project settings, because it selects what runs with host
 * permissions inside every new worktree. `copy` never takes caches, local
 * overrides, backups or graph databases; `npm-ci-offline` installs from the
 * pinned lockfile into the fresh tree and never touches the parent checkout.
 */

import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { settingsFilePath } from "./settings.js";

export class WorktreeSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorktreeSetupError";
  }
}

export type WorktreeSerenaMode = "tracked" | "copy";
export type WorktreeDependencyMode = "none" | "npm-ci-offline";

export interface WorktreeSetupProject {
  /** Absolute, real path of the project checkout this entry applies to. */
  root: string;
  /** `tracked`: `.serena/project.yml` must come from git. `copy`: copy it from the source checkout. */
  serena: WorktreeSerenaMode;
  /** `npm-ci-offline`: install the pinned lockfile inside the fresh worktree. */
  dependencies: WorktreeDependencyMode;
  /** Files whose symbols the readiness probe asks Serena to outline. */
  probes: string[];
}

export interface WorktreeSetupConfig {
  projects: WorktreeSetupProject[];
}

export type WorktreeCommandResult = { code: number; stdout: string; stderr: string };
export type WorktreeCommandRunner = (
  argv: string[],
  options: { cwd: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<WorktreeCommandResult>;

export interface PrepareWorktreeOptions {
  sourceRoot: string;
  worktreeRoot: string;
  project: WorktreeSetupProject;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Injectable for tests; defaults to a real, output-bounded child process. */
  runCommand?: WorktreeCommandRunner;
}

export interface PreparedWorktree {
  serena: "tracked" | "copied";
  dependencies: "installed" | "skipped";
}

const PROJECT_KEYS = new Set(["root", "serena", "dependencies", "probes"]);
const CONFIG_KEYS = new Set(["projects"]);
const DEFAULT_TIMEOUT_MS = 120_000;
const OUTPUT_CAP = 64 * 1024;

const isRegularFile = (path: string): boolean => {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};

const isDirectory = (path: string): boolean => {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};

const rejectUnknownKeys = (value: Record<string, unknown>, allowed: Set<string>, where: string): void => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new WorktreeSetupError(`${where}: unknown key "${key}"`);
  }
};

const parseProject = (raw: unknown, index: number): WorktreeSetupProject => {
  const where = `worktreeSetup.projects[${index}]`;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorktreeSetupError(`${where}: must be an object`);
  }
  const value = raw as Record<string, unknown>;
  rejectUnknownKeys(value, PROJECT_KEYS, where);

  const root = value.root;
  if (typeof root !== "string" || root.trim() === "" || !isAbsolute(root)) {
    throw new WorktreeSetupError(`${where}.root: must be an absolute path`);
  }
  const resolvedRoot = resolve(root);
  if (!isDirectory(resolvedRoot)) {
    throw new WorktreeSetupError(`${where}.root: not a directory: ${resolvedRoot}`);
  }

  const serena = value.serena;
  if (serena !== "tracked" && serena !== "copy") {
    throw new WorktreeSetupError(`${where}.serena: must be "tracked" or "copy"`);
  }

  const dependencies = value.dependencies;
  if (dependencies !== "none" && dependencies !== "npm-ci-offline") {
    throw new WorktreeSetupError(`${where}.dependencies: must be "none" or "npm-ci-offline"`);
  }

  const probesRaw = value.probes ?? [];
  if (!Array.isArray(probesRaw)) throw new WorktreeSetupError(`${where}.probes: must be an array`);
  const probes: string[] = [];
  for (const probe of probesRaw) {
    if (typeof probe !== "string" || probe.trim() === "" || probe.includes("\0")) {
      throw new WorktreeSetupError(`${where}.probes: entries must be non-empty relative paths`);
    }
    const normalized = normalize(probe);
    if (isAbsolute(normalized) || normalized === ".." || normalized.startsWith(`..${sep}`)) {
      throw new WorktreeSetupError(`${where}.probes: "${probe}" escapes the project root`);
    }
    if (!probes.includes(normalized)) probes.push(normalized);
  }

  return { root: realpathSync(resolvedRoot), serena, dependencies, probes };
};

const parseConfig = (raw: unknown): WorktreeSetupConfig => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorktreeSetupError("worktreeSetup: must be an object");
  }
  const value = raw as Record<string, unknown>;
  rejectUnknownKeys(value, CONFIG_KEYS, "worktreeSetup");
  if (!Array.isArray(value.projects)) {
    throw new WorktreeSetupError("worktreeSetup.projects: must be an array");
  }
  const projects = value.projects.map(parseProject);
  const seen = new Set<string>();
  for (const project of projects) {
    if (seen.has(project.root)) {
      throw new WorktreeSetupError(`worktreeSetup.projects: duplicate root ${project.root}`);
    }
    seen.add(project.root);
  }
  return { projects };
};

/**
 * Read the operator-only setup config from the GLOBAL settings file. A missing
 * file or key means "no setup". A present but malformed value throws: silently
 * skipping it would dispatch an unprepared worktree while claiming it was set up.
 */
export function loadWorktreeSetup(cwd: string = process.cwd()): WorktreeSetupConfig | undefined {
  const path = settingsFilePath("global", cwd);
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    // loadSettings already warns about a malformed file at session start.
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const value = (parsed as Record<string, unknown>).worktreeSetup;
  if (value === undefined || value === false) return undefined;
  return parseConfig(value);
}

/** The entry for a source checkout, or undefined when the project opted out. */
export function worktreeSetupFor(
  config: WorktreeSetupConfig | undefined,
  sourceRoot: string,
): WorktreeSetupProject | undefined {
  if (!config) return undefined;
  let root: string;
  try {
    root = realpathSync(sourceRoot);
  } catch {
    root = resolve(sourceRoot);
  }
  return config.projects.find((project) => project.root === root);
}

const listMarkdownMemories = (root: string): string[] => {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new WorktreeSetupError(`serena: refusing symlink in memories: ${full}`);
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        out.push(relative(root, full));
      }
    }
  };
  walk(root);
  return out.sort();
};

const prepareSerena = (
  project: WorktreeSetupProject,
  sourceRoot: string,
  worktreeRoot: string,
): "tracked" | "copied" => {
  const targetConfig = join(worktreeRoot, ".serena", "project.yml");
  if (project.serena === "tracked") {
    if (!isRegularFile(targetConfig)) {
      throw new WorktreeSetupError(
        `serena: tracked project.yml missing at ${targetConfig}; commit .serena/project.yml or use "copy"`,
      );
    }
    return "tracked";
  }

  const sourceDir = join(sourceRoot, ".serena");
  const sourceConfig = join(sourceDir, "project.yml");
  if (!isRegularFile(sourceConfig)) {
    throw new WorktreeSetupError(`serena: source project.yml missing at ${sourceConfig}`);
  }
  if (existsSync(targetConfig)) {
    throw new WorktreeSetupError(
      `serena: ${targetConfig} already exists; use "tracked" instead of "copy"`,
    );
  }
  mkdirSync(dirname(targetConfig), { recursive: true });
  copyFileSync(sourceConfig, targetConfig);

  const sourceMemories = join(sourceDir, "memories");
  if (isDirectory(sourceMemories)) {
    for (const memory of listMarkdownMemories(sourceMemories)) {
      const target = join(worktreeRoot, ".serena", "memories", memory);
      if (existsSync(target)) {
        throw new WorktreeSetupError(`serena: refusing to overwrite ${target}`);
      }
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(sourceMemories, memory), target);
    }
  }
  return "copied";
};

const defaultRunner: WorktreeCommandRunner = (argv, options) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      signal: options.signal,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const append = (current: string, chunk: Buffer): string =>
      current.length >= OUTPUT_CAP ? current : current + chunk.toString("utf-8").slice(0, OUTPUT_CAP - current.length);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        code: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr: timedOut ? `${stderr}\n[timed out after ${options.timeoutMs}ms]`.trim() : stderr,
      });
    });
  });

const installNpmDependencies = async (
  worktreeRoot: string,
  options: PrepareWorktreeOptions,
): Promise<void> => {
  for (const name of ["package.json", "package-lock.json"]) {
    if (!isRegularFile(join(worktreeRoot, name))) {
      throw new WorktreeSetupError(
        `dependencies: npm-ci-offline needs a regular ${name} at the worktree root`,
      );
    }
  }
  const run = options.runCommand ?? defaultRunner;
  const result = await run(
    ["npm", "ci", "--offline", "--ignore-scripts", "--include=dev", "--no-audit", "--no-fund"],
    {
      cwd: worktreeRoot,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-20).join("\n");
    throw new WorktreeSetupError(`dependencies: npm ci exited ${result.code}${detail ? `:\n${detail}` : ""}`);
  }
};

/**
 * Prepare one freshly created worktree. Idempotence is not assumed: the caller
 * runs this once per worktree, before the child session exists.
 */
export async function prepareWorktree(options: PrepareWorktreeOptions): Promise<PreparedWorktree> {
  if (options.signal?.aborted) throw new WorktreeSetupError("aborted before setup");
  const sourceRoot = realpathSync(options.sourceRoot);
  const worktreeRoot = realpathSync(options.worktreeRoot);
  const serena = prepareSerena(options.project, sourceRoot, worktreeRoot);
  let dependencies: PreparedWorktree["dependencies"] = "skipped";
  if (options.project.dependencies === "npm-ci-offline") {
    await installNpmDependencies(worktreeRoot, options);
    dependencies = "installed";
  }
  return { serena, dependencies };
}
