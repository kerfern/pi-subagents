import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  requestSerenaReadiness,
  SERENA_READINESS_REQUEST,
  SERENA_READINESS_RESPONSE,
  type SerenaReadinessRequest,
} from "../src/serena-readiness.js";

const respondOnce = (
  bus: ReturnType<typeof createEventBus>,
  answer: (request: SerenaReadinessRequest) => Record<string, unknown> | undefined,
): void => {
  bus.on(SERENA_READINESS_REQUEST, (raw) => {
    const request = raw as SerenaReadinessRequest;
    const response = answer(request);
    if (response) queueMicrotask(() => bus.emit(SERENA_READINESS_RESPONSE, response));
  });
};

describe("Serena readiness handshake", () => {
  it("resolves when the child proves every probe", async () => {
    const bus = createEventBus();
    const seen: SerenaReadinessRequest[] = [];
    respondOnce(bus, (request) => {
      seen.push(request);
      return {
        requestId: request.requestId,
        projectRoot: request.projectRoot,
        status: "ready",
        checks: request.probes.map((probe) => ({ probe, ok: true })),
      };
    });

    await requestSerenaReadiness(bus, { projectRoot: "/tmp/project", probes: ["a.ts"], timeoutMs: 1_000 });
    expect(seen[0]?.probes).toEqual(["a.ts"]);
  });

  it("rejects a failed child answer", async () => {
    const bus = createEventBus();
    respondOnce(bus, (request) => ({
      requestId: request.requestId,
      projectRoot: request.projectRoot,
      status: "failed",
      reason: "a.ts: no LSP",
    }));

    await expect(
      requestSerenaReadiness(bus, { projectRoot: "/tmp/project", probes: ["a.ts"], timeoutMs: 1_000 }),
    ).rejects.toThrow(/Serena readiness failed: a\.ts: no LSP/);
  });

  it("rejects an answer for another project root", async () => {
    const bus = createEventBus();
    respondOnce(bus, (request) => ({
      requestId: request.requestId,
      projectRoot: "/tmp/other",
      status: "ready",
    }));

    await expect(
      requestSerenaReadiness(bus, { projectRoot: "/tmp/project", probes: ["a.ts"], timeoutMs: 1_000 }),
    ).rejects.toThrow(/expected \/tmp\/project/);
  });

  it("ignores a stale request id and times out", async () => {
    const bus = createEventBus();
    respondOnce(bus, (request) => ({
      requestId: `${request.requestId}-stale`,
      projectRoot: request.projectRoot,
      status: "ready",
    }));

    await expect(
      requestSerenaReadiness(bus, { projectRoot: "/tmp/project", probes: ["a.ts"], timeoutMs: 25 }),
    ).rejects.toThrow(/timed out/);
  });
});
