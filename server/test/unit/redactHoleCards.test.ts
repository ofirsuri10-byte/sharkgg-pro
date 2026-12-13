import { describe, expect, it } from 'vitest';

import { SeatStatus } from '../../src/poker';
import type { Card } from '../../src/poker/cards';
import type { PokerTableState, Seat } from '../../src/poker/types';
import { redactStateFor } from '../../src/socket/redact';

/**
 * Regression guard: a player must NEVER receive another player's hole cards
 * over the wire. `redactStateFor` is the single control that enforces this for
 * every `server:tableStateUpdate` / ack / resync, so it is pinned here.
 *
 * The live two-player socket test (SECURITY-REVIEW-2026-12-09.md) proved the
 * same end-to-end; this keeps it from regressing without needing a DB/socket.
 */

const card = (rank: string, suit: string): Card => ({ rank, suit }) as Card;
const AK: Card[] = [card('A', 's'), card('K', 's')];
const QJ: Card[] = [card('Q', 'h'), card('J', 'h')];
const T9: Card[] = [card('T', 'd'), card('9', 'd')];

/** Minimal state carrying only the fields `redactStateFor` reads. */
function stateWith(seats: Array<Partial<Seat>>): PokerTableState {
  return {
    communityCards: [],
    seats: seats.map((s, i) => ({
      index: i,
      userId: null,
      stack: 1000,
      status: SeatStatus.ACTIVE,
      holeCards: [],
      ...s,
    })),
  } as unknown as PokerTableState;
}

const cardsAt = (state: PokerTableState, i: number): Card[] => state.seats[i]!.holeCards;

describe('redactStateFor — opponents\' hole cards never leak', () => {
  it('shows a player only their own cards, blanks every opponent (mid-hand)', () => {
    const state = stateWith([
      { userId: 'A', holeCards: AK },
      { userId: 'B', holeCards: QJ },
    ]);

    const forA = redactStateFor(state, 'A', false);
    expect(cardsAt(forA, 0)).toHaveLength(2); // A sees own cards
    expect(cardsAt(forA, 1)).toEqual([]); // B's cards blanked

    const forB = redactStateFor(state, 'B', false);
    expect(cardsAt(forB, 0)).toEqual([]); // A's cards blanked
    expect(cardsAt(forB, 1)).toHaveLength(2); // B sees own cards
  });

  it('shows a spectator (null viewer) no hole cards at all mid-hand', () => {
    const state = stateWith([
      { userId: 'A', holeCards: AK },
      { userId: 'B', holeCards: QJ },
    ]);
    const forSpectator = redactStateFor(state, null, false);
    expect(cardsAt(forSpectator, 0)).toEqual([]);
    expect(cardsAt(forSpectator, 1)).toEqual([]);
  });

  it('at a showdown reveal, exposes live (ACTIVE/ALL_IN) seats but keeps folded seats mucked', () => {
    const state = stateWith([
      { userId: 'A', holeCards: AK, status: SeatStatus.ACTIVE },
      { userId: 'B', holeCards: QJ, status: SeatStatus.FOLDED },
      { userId: 'C', holeCards: T9, status: SeatStatus.ALL_IN },
    ]);

    const forSpectator = redactStateFor(state, null, true);
    expect(cardsAt(forSpectator, 0)).toHaveLength(2); // ACTIVE shown at showdown
    expect(cardsAt(forSpectator, 1)).toEqual([]); // FOLDED stays hidden (mucked)
    expect(cardsAt(forSpectator, 2)).toHaveLength(2); // ALL_IN shown at showdown
  });

  it('does not mutate the source state (each viewer gets an independent copy)', () => {
    const state = stateWith([
      { userId: 'A', holeCards: AK },
      { userId: 'B', holeCards: QJ },
    ]);
    redactStateFor(state, 'A', false);
    // The original must be untouched so the next viewer still redacts correctly.
    expect(cardsAt(state, 1)).toHaveLength(2);
  });

  it('never ships another player\'s autoRebuy flag', () => {
    const state = stateWith([
      { userId: 'A', holeCards: AK, autoRebuy: true },
      { userId: 'B', holeCards: QJ, autoRebuy: true },
    ]);
    const forA = redactStateFor(state, 'A', false);
    expect(forA.seats[0]!.autoRebuy).toBe(true); // own flag kept
    expect(forA.seats[1]!.autoRebuy).toBeUndefined(); // opponent's stripped
  });
});
