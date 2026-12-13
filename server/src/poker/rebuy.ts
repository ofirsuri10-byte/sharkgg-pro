/**
 * Rebuy / top-up math (Sprint 24) — pure, all integer cents. The table max
 * buy-in is a hard cap on a seated stack: a rebuy can never take it above.
 */

/** Most that can be added to `stackCents` without passing `buyInMaxCents` (≥ 0). */
export function rebuyHeadroomCents(stackCents: number, buyInMaxCents: number): number {
  return Math.max(0, buyInMaxCents - stackCents);
}

/** An explicit rebuy of exactly `amountCents` is allowed iff it fits under the max. */
export function fitsUnderTableMax(
  stackCents: number,
  amountCents: number,
  buyInMaxCents: number,
): boolean {
  return amountCents <= rebuyHeadroomCents(stackCents, buyInMaxCents);
}

/**
 * A rebuy queued during a hand is applied at hand end, when the stack may
 * have grown: it's clamped to the remaining headroom (0 ⇒ nothing to apply).
 */
export function clampQueuedRebuy(
  stackCents: number,
  queuedCents: number,
  buyInMaxCents: number,
): number {
  return Math.max(0, Math.min(queuedCents, rebuyHeadroomCents(stackCents, buyInMaxCents)));
}

/**
 * Auto-rebuy after a hand: when the stack is below the table min buy-in (or
 * empty), top up to `targetCents` (capped at the table max). Returns the
 * amount to add, 0 when no top-up is due.
 */
export function autoRebuyAmountCents(
  stackCents: number,
  targetCents: number,
  buyInMinCents: number,
  buyInMaxCents: number,
): number {
  if (stackCents > 0 && stackCents >= buyInMinCents) return 0;
  const target = Math.min(targetCents, buyInMaxCents);
  return Math.max(0, target - stackCents);
}
