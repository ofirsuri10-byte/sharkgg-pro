// Pure helpers for `client:playerAction` (no React Native imports) so they can
// be unit tested with `node --test`.
//
// Audit E2: the server gives every decision point a number (`turnSeq`, sent in
// each table state and action prompt). Every action must carry the number of
// the decision the player was LOOKING AT when they tapped — never "whatever is
// current now" — so a double tap or a late packet can't land on a newer,
// bigger bet. The server refuses a non-matching number with `STALE_ACTION`.

export type ActionName = 'FOLD' | 'CHECK' | 'CALL' | 'RAISE';

export interface OutgoingPlayerAction {
  tableId: string;
  action: ActionName;
  amount?: number;
  turnSeq?: number;
}

/** The refusal code for an action that answered an already-finished decision. */
export const STALE_ACTION_CODE = 'STALE_ACTION';

export const isStaleActionCode = (code: string | null | undefined): boolean =>
  code === STALE_ACTION_CODE;

/**
 * Build the payload for an action taken on `shownState` — the table state on
 * screen at the moment of the tap. `turnSeq` is left out only when the state
 * has none (a server from before the fix, which ignores the field).
 */
export function buildPlayerAction(
  tableId: string,
  action: ActionName,
  amount: number | undefined,
  shownState: { turnSeq?: number } | null | undefined,
): OutgoingPlayerAction {
  const seq = shownState?.turnSeq;
  const payload: OutgoingPlayerAction = { tableId, action };
  if (amount !== undefined) payload.amount = amount;
  if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) payload.turnSeq = seq;
  return payload;
}

/**
 * After the player sends an action, the next one cannot be sent — and the
 * buttons stay disabled — for this long, even if the turn has already come
 * back to them. A double tap is ~100–350 ms; if the opponent answers at once
 * (a bot, a pre-selected action, an auto-fold) the second tap would otherwise
 * land on the NEW decision, which the server rightly accepts because it is the
 * one on screen. Found in the simulator (audit E2): three taps 200 ms apart on
 * "Call 1" also called the opponent's instant raise.
 */
export const MIN_RETAP_MS = 700;

/** Ms still to wait before another action may be sent (0 = go ahead). */
export function retapWaitMs(lastSentAt: number, now: number): number {
  if (!(lastSentAt > 0)) return 0;
  const elapsed = now - lastSentAt;
  // A clock that jumped backwards must not lock the buttons for long.
  if (elapsed < 0) return 0;
  return Math.max(0, MIN_RETAP_MS - elapsed);
}
