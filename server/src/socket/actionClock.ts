/**
 * Per-table action clock.
 *
 * The `PokerTable` engine is a pure state machine — it never advances on its
 * own when a player stalls. This module runs one timer per table for the seat
 * currently to act; when it expires the caller auto-applies CHECK (if legal)
 * or FOLD and moves the hand on.
 *
 * Timers live for the process (single-node). Multi-node coordination (a Redis
 * lock / adapter) is deferred to a later sprint.
 */

export interface ActionClock {
  seatIndex: number;
  userId: string;
  /** The engine's `turnSeq` this clock was armed for — one clock per turn. */
  turnSeq: number;
  /** Epoch ms the clock expires. */
  deadline: number;
}

interface ClockEntry extends ActionClock {
  timer: NodeJS.Timeout;
}

const clocks = new Map<string, ClockEntry>();

/**
 * Start (replacing any existing) the clock for `tableId`. `onExpire` fires once
 * if the player doesn't act in time; it is not called if the clock is cleared
 * or replaced first.
 */
export function armActionClock(
  tableId: string,
  seatIndex: number,
  userId: string,
  turnSeq: number,
  durationMs: number,
  onExpire: () => void,
): ActionClock {
  clearActionClock(tableId);
  const deadline = Date.now() + durationMs;
  const timer = setTimeout(() => {
    clocks.delete(tableId);
    onExpire();
  }, durationMs);
  // Don't keep the event loop alive just for an idle table clock.
  timer.unref?.();
  const entry: ClockEntry = { seatIndex, userId, turnSeq, deadline, timer };
  clocks.set(tableId, entry);
  return { seatIndex, userId, turnSeq, deadline };
}

export function clearActionClock(tableId: string): void {
  const entry = clocks.get(tableId);
  if (entry) {
    clearTimeout(entry.timer);
    clocks.delete(tableId);
  }
}

export function getActionClock(tableId: string): ActionClock | undefined {
  const entry = clocks.get(tableId);
  return entry
    ? {
        seatIndex: entry.seatIndex,
        userId: entry.userId,
        turnSeq: entry.turnSeq,
        deadline: entry.deadline,
      }
    : undefined;
}

/** Test / shutdown hook. */
export function _resetActionClocks(): void {
  for (const entry of clocks.values()) clearTimeout(entry.timer);
  clocks.clear();
}
