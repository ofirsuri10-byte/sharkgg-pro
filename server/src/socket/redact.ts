import { SeatStatus } from '../poker';
import type { PokerTableState } from '../poker/types';

/**
 * Per-viewer redaction of a table snapshot.
 *
 * A player must never see another player's hole cards over the wire. This
 * returns a copy of `state` with every seat's `holeCards` blanked **except**:
 *   - the viewer's own seat (always), and
 *   - at a real showdown (`reveal`), every seat still live in the hand
 *     (`ACTIVE` / `ALL_IN`). Folded, sitting-out and empty seats stay hidden —
 *     their cards are mucked.
 *
 * Each seat's `autoRebuy` flag likewise goes only to its own player.
 *
 * `viewerUserId` is `null` for a spectator (sees no hole cards at all until a
 * showdown reveal).
 */
export function redactStateFor(
  state: PokerTableState,
  viewerUserId: string | null,
  reveal: boolean,
): PokerTableState {
  return {
    ...state,
    communityCards: state.communityCards.map((c) => ({ ...c })),
    seats: state.seats.map((seat) => {
      const isOwn = viewerUserId != null && seat.userId === viewerUserId;
      const shownAtShowdown =
        reveal &&
        seat.holeCards.length > 0 &&
        (seat.status === SeatStatus.ACTIVE || seat.status === SeatStatus.ALL_IN);

      // `autoRebuy` is private to the seat's own player.
      const base = isOwn ? { ...seat } : { ...seat, autoRebuy: undefined };
      if (isOwn || shownAtShowdown) {
        return { ...base, holeCards: seat.holeCards.map((c) => ({ ...c })) };
      }
      return { ...base, holeCards: [] };
    }),
  };
}
