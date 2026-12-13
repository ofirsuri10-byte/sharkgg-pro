import { randomInt } from 'node:crypto';

/**
 * Card model + deck utilities for the poker engine.
 *
 * A card is a plain `{ rank, suit }` object so it serialises cleanly over
 * Socket.io. Suits use single lowercase letters, ranks use the usual poker
 * short-hand (`T` = ten).
 */

export const SUITS = ['c', 'd', 'h', 's'] as const;
export const RANKS = [
  '2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A',
] as const;

export type Suit = (typeof SUITS)[number];
export type Rank = (typeof RANKS)[number];

export interface Card {
  rank: Rank;
  suit: Suit;
}

/** A fresh, ordered 52-card deck. */
export function createDeck(): Card[] {
  const deck: Card[] = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ rank, suit });
    }
  }
  return deck;
}

/**
 * Cryptographically-seeded Fisher–Yates shuffle.
 *
 * `crypto.randomInt` pulls from the OS CSPRNG and uses rejection sampling, so
 * there is no modulo bias — every one of the 52! orderings is equally likely.
 * Returns a new array; the input is left untouched.
 */
export function secureShuffle<T>(source: readonly T[]): T[] {
  const shuffled = [...source];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomInt(i + 1); // 0 <= j <= i
    const tmp = shuffled[i] as T;
    shuffled[i] = shuffled[j] as T;
    shuffled[j] = tmp;
  }
  return shuffled;
}

/** `{ rank: 'A', suit: 's' }` -> `"As"`. Handy for logs. */
export function cardToString(card: Card): string {
  return `${card.rank}${card.suit}`;
}
