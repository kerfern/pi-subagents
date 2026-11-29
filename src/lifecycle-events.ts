/**
 * Child-session lifecycle broadcasts for in-process subagents.
 *
 * The channel names and payloads are a cross-extension contract, spec'd by the
 * permission layer in `@gotgenes/pi-permission-system`
 * (`docs/subagent-integration.md`): a permission layer registers the child when
 * `session-created` fires, optionally alarms on `bound`, and unregisters on
 * `disposed`. Without them, a child's own extension instance cannot tell that it
 * runs under an operator-authorized parent — which is why a root `--auto-approve`
 * never covered child asks.
 *
 * Out-of-process implementations announce the parent through
 * `PI_SUBAGENT_PARENT_SESSION` instead; this package spawns sessions in-process
 * with `createAgentSession()`, so it emits the events.
 */
export const SUBAGENT_CHILD_SESSION_CREATED = "subagents:child:session-created";
export const SUBAGENT_CHILD_BOUND = "subagents:child:bound";
export const SUBAGENT_CHILD_DISPOSED = "subagents:child:disposed";

/** Payload for `session-created` / `bound`; `disposed` carries only `sessionId`. */
export interface ChildSessionLifecyclePayload {
  sessionId: string;
  parentSessionId?: string;
}

/** The event-bus shape the emitters need, so a stubbed host degrades quietly. */
export interface ChildLifecycleBus {
  emit(event: string, payload: unknown): void;
}

/** Fire-and-forget: a missing bus (stubbed sessions in tests) is not an error. */
export function emitChildLifecycle(
  bus: ChildLifecycleBus | undefined,
  event: string,
  payload: ChildSessionLifecyclePayload,
): void {
  bus?.emit(event, payload);
}

/**
 * Live owners per child session id, one token each.
 *
 * One id can be held by several owners at once: a resumed `@mention` reopens the
 * same conversation while the old record is still on its way out. Registration is
 * keyed by session id, so the listener must be told about the LAST owner leaving,
 * not the first — and a release that arrives after its owner already left must not
 * decrement somebody else's claim on the same id.
 */
const announcements = new Map<string, Set<symbol>>();

/**
 * Announce a child session, registering it once however many owners hold it.
 *
 * Returns this owner's release, or undefined when the session exposes no id (a
 * stubbed session in tests). The release is idempotent per owner: calling it twice
 * releases one claim, never a live replacement's.
 */
export function announceChildLifecycle(
  bus: ChildLifecycleBus | undefined,
  payload: ChildSessionLifecyclePayload | undefined,
): (() => void) | undefined {
  if (payload === undefined) return undefined;
  const { sessionId } = payload;
  const token = Symbol(sessionId);
  const owners = announcements.get(sessionId);
  if (owners === undefined) {
    announcements.set(sessionId, new Set([token]));
    emitChildLifecycle(bus, SUBAGENT_CHILD_SESSION_CREATED, payload);
  } else {
    // A second announcement of a live id must not re-register: the listener
    // already tracks it, and a duplicate `session-created` would reset its parent.
    owners.add(token);
  }
  return () => {
    const live = announcements.get(sessionId);
    if (live === undefined || !live.delete(token)) return;
    if (live.size > 0) return;
    announcements.delete(sessionId);
    emitChildLifecycle(bus, SUBAGENT_CHILD_DISPOSED, { sessionId });
  };
}
