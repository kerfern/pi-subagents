/**
 * serena-readiness.ts — bounded proof that a child's Serena backend actually
 * works before the child is prompted.
 *
 * `pi-serena-tools` activates the project during `session_start` and swallows
 * activation errors, so "the extension loaded" is not evidence. This handshake
 * runs on the child-local event bus after bind:
 *
 *   parent  -> serena:readiness:request   { requestId, projectRoot, probes }
 *   child   -> serena:readiness:response  { requestId, projectRoot, status, ... }
 *
 * The child answers by outlining every probe file through its live Serena
 * client. No response, a mismatched project, or a failed probe rejects.
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { EventBus } from "@earendil-works/pi-coding-agent";

export const SERENA_READINESS_REQUEST = "serena:readiness:request";
export const SERENA_READINESS_RESPONSE = "serena:readiness:response";

export interface SerenaReadinessRequest {
  requestId: string;
  projectRoot: string;
  probes: string[];
}

export interface SerenaReadinessCheck {
  probe: string;
  ok: boolean;
  reason?: string;
}

export interface SerenaReadinessResponse {
  requestId: string;
  projectRoot: string;
  status: "ready" | "failed";
  reason?: string;
  checks?: SerenaReadinessCheck[];
}

/** Compare the same path through symlinks (`/tmp` vs `/private/tmp`). */
export const canonicalPath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

const parseResponse = (raw: unknown): SerenaReadinessResponse | undefined => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.requestId !== "string" || typeof value.projectRoot !== "string") return undefined;
  if (value.status !== "ready" && value.status !== "failed") return undefined;
  const checks: SerenaReadinessCheck[] | undefined = Array.isArray(value.checks)
    ? value.checks.flatMap((check) => {
        if (check === null || typeof check !== "object" || Array.isArray(check)) return [];
        const item = check as Record<string, unknown>;
        if (typeof item.probe !== "string" || typeof item.ok !== "boolean") return [];
        return [{
          probe: item.probe,
          ok: item.ok,
          ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
        }];
      })
    : undefined;
  return {
    requestId: value.requestId,
    projectRoot: value.projectRoot,
    status: value.status,
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    ...(checks !== undefined ? { checks } : {}),
  };
};

export interface RequestSerenaReadinessOptions {
  projectRoot: string;
  probes: string[];
  timeoutMs: number;
}

/** Resolve only when the child proves every probe; reject on timeout or failure. */
export async function requestSerenaReadiness(
  bus: EventBus,
  options: RequestSerenaReadinessOptions,
): Promise<void> {
  const requestId = randomUUID();
  const projectRoot = canonicalPath(options.projectRoot);
  await new Promise<void>((resolvePromise, reject) => {
    let off: (() => void) | undefined;
    const timer = setTimeout(() => {
      off?.();
      reject(new Error(`Serena readiness timed out after ${options.timeoutMs}ms for ${projectRoot}`));
    }, options.timeoutMs);
    off = bus.on(SERENA_READINESS_RESPONSE, (raw) => {
      const response = parseResponse(raw);
      if (!response || response.requestId !== requestId) return;
      clearTimeout(timer);
      off?.();
      if (canonicalPath(response.projectRoot) !== projectRoot) {
        reject(new Error(
          `Serena readiness answered for ${response.projectRoot}, expected ${projectRoot}`,
        ));
        return;
      }
      if (response.status !== "ready") {
        reject(new Error(`Serena readiness failed: ${response.reason ?? "unknown reason"}`));
        return;
      }
      resolvePromise();
    });
    bus.emit(SERENA_READINESS_REQUEST, {
      requestId,
      projectRoot,
      probes: options.probes,
    } satisfies SerenaReadinessRequest);
  });
}
