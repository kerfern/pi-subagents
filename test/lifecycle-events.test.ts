import { describe, expect, it, vi } from "vitest";
import {
  announceChildLifecycle,
  emitChildLifecycle,
  SUBAGENT_CHILD_BOUND,
  SUBAGENT_CHILD_DISPOSED,
  SUBAGENT_CHILD_SESSION_CREATED,
} from "../src/lifecycle-events.js";

function bus() {
  return { emit: vi.fn() };
}

describe("child lifecycle announcements", () => {
  it("announces a session once, however many owners hold it", () => {
    const events = bus();
    announceChildLifecycle(events, { sessionId: "shared-1", parentSessionId: "root" });
    announceChildLifecycle(events, { sessionId: "shared-1", parentSessionId: "root" });

    expect(events.emit).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith(SUBAGENT_CHILD_SESSION_CREATED, {
      sessionId: "shared-1",
      parentSessionId: "root",
    });
  });

  it("releases only on the last owner's release", () => {
    const events = bus();
    const first = announceChildLifecycle(events, { sessionId: "shared-2" });
    announceChildLifecycle(events, { sessionId: "shared-2" });

    first?.();
    expect(events.emit).not.toHaveBeenCalledWith(SUBAGENT_CHILD_DISPOSED, { sessionId: "shared-2" });
    first?.();
    expect(events.emit).not.toHaveBeenCalledWith(SUBAGENT_CHILD_DISPOSED, { sessionId: "shared-2" });
  });

  it("treats a release without an announcement as a no-op", () => {
    const events = bus();
    const release = announceChildLifecycle(events, { sessionId: "never-announced" });
    release?.();
    release?.();
    expect(events.emit).toHaveBeenCalledTimes(2); // created + disposed, never a third
    expect(events.emit.mock.calls.filter(([event]) => event === SUBAGENT_CHILD_DISPOSED)).toHaveLength(1);
  });

  it("re-announces a reopened session after its last owner released it", () => {
    const events = bus();
    announceChildLifecycle(events, { sessionId: "reopened-1" })?.();
    announceChildLifecycle(events, { sessionId: "reopened-1" });

    const created = events.emit.mock.calls.filter(([event]) => event === SUBAGENT_CHILD_SESSION_CREATED);
    expect(created).toHaveLength(2);
  });

  it("emits nothing for a session without an id, and accepts a missing bus", () => {
    const events = bus();
    expect(announceChildLifecycle(events, undefined)).toBeUndefined();
    expect(events.emit).not.toHaveBeenCalled();
    announceChildLifecycle(undefined, { sessionId: "busless-1" });
    emitChildLifecycle(undefined, SUBAGENT_CHILD_BOUND, { sessionId: "busless-1" });
  });
});
