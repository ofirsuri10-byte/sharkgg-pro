/**
 * Table creation money rules (Sprint 29): exact integer cents + basis points,
 * legacy whole-chip input converted exactly, ClubGG form fields validated,
 * and modes the engine doesn't play rejected.
 */
import { describe, expect, it } from 'vitest';

import { ValidationError } from '../../src/services/errors';
import {
  assertValidTableConfig,
  type CreateTableInput,
  tableMoneyFromWholeChips,
  tableMoneyView,
} from '../../src/services/TableService';

const CENTS: CreateTableInput = {
  gameType: 'NLH',
  maxPlayers: 6,
  actionTime: 15,
  smallBlindCents: 1,
  bigBlindCents: 2,
  buyInMinCents: 40,
  buyInMaxCents: 200,
  feeBps: 300,
  feeCapCents: 0,
};

const bad = (input: Partial<CreateTableInput>) => () => assertValidTableConfig({ ...CENTS, ...input } as CreateTableInput);

describe('table money in cents', () => {
  it('accepts ClubGG micro stakes exactly (0.01/0.02, 20–100 BB, 3%)', () => {
    const c = assertValidTableConfig(CENTS);
    expect(c).toMatchObject({
      smallBlindCents: 1, bigBlindCents: 2, buyInMinCents: 40, buyInMaxCents: 200,
      feeBps: 300, feeCapCents: 0, anteCents: 0,
      gameMode: 'REGULAR', boards: 1, autoStartPlayers: 2, title: '',
    });
  });

  it('accepts every 0.5% fee step from 0% to 10%', () => {
    for (let bps = 0; bps <= 1000; bps += 50) {
      expect(assertValidTableConfig({ ...CENTS, feeBps: bps }).feeBps).toBe(bps);
    }
  });

  it('accepts a sub-chip cap and ante (0.5 BB at 0.01/0.02 = 1 cent)', () => {
    const c = assertValidTableConfig({ ...CENTS, feeCapCents: 1, anteCents: 1 });
    expect(c.feeCapCents).toBe(1);
    expect(c.anteCents).toBe(1);
  });

  it('accepts digit strings and rejects fractions, negatives, floats and garbage', () => {
    expect(assertValidTableConfig({ ...CENTS, bigBlindCents: '2' }).bigBlindCents).toBe(2);
    expect(bad({ bigBlindCents: 2.5 })).toThrow(ValidationError);
    expect(bad({ smallBlindCents: 0 })).toThrow(ValidationError);
    expect(bad({ smallBlindCents: -1 })).toThrow(ValidationError);
    expect(bad({ buyInMinCents: '0.40' })).toThrow(ValidationError);
    expect(bad({ feeBps: 10_001 })).toThrow(ValidationError);
    expect(bad({ feeBps: 2.5 })).toThrow(ValidationError);
    expect(bad({ feeCapCents: -1 })).toThrow(ValidationError);
    expect(bad({ anteCents: 'x' })).toThrow(ValidationError);
    expect(bad({ bigBlindCents: Number.MAX_SAFE_INTEGER + 2 })).toThrow(ValidationError);
  });

  it('keeps the stake rules in cents', () => {
    expect(bad({ smallBlindCents: 3, bigBlindCents: 2 })).toThrow(/smallBlind cannot be greater/);
    expect(bad({ buyInMinCents: 1 })).toThrow(/at least one big blind/);
    expect(bad({ buyInMinCents: 300, buyInMaxCents: 200 })).toThrow(/buyInMin cannot be greater/);
    expect(bad({ buyInMaxCents: 2001 })).toThrow(/1000 big blinds/);
    expect(bad({ anteCents: 21 })).toThrow(/ante cannot exceed/);
  });

  it('never mixes cents and legacy chip input', () => {
    expect(bad({ smallBlind: 1 } as Partial<CreateTableInput>)).toThrow(/not both/);
  });

  it('converts legacy whole-chip input exactly (×100, % → bps)', () => {
    const c = assertValidTableConfig({
      gameType: 'NLH', maxPlayers: 9, actionTime: 15,
      smallBlind: 5, bigBlind: 10, buyInMin: 200, buyInMax: 2000, fee: 5, feeCap: 3,
    });
    expect(c).toMatchObject({
      smallBlindCents: 500, bigBlindCents: 1000, buyInMinCents: 20_000, buyInMaxCents: 200_000,
      feeBps: 500, feeCapCents: 300, anteCents: 0,
    });
  });

  it('rejects modes and boards the engine does not play yet', () => {
    expect(bad({ gameMode: 'SQUID' })).toThrow(/not supported yet/);
    expect(bad({ gameMode: 'CUCURUCHO' })).toThrow(/not supported yet/);
    expect(bad({ boards: 2 })).toThrow(/double board/);
    expect(assertValidTableConfig({ ...CENTS, gameMode: 'REGULAR', boards: 1 }).gameMode).toBe('REGULAR');
  });

  it('validates the ClubGG form fields', () => {
    expect(assertValidTableConfig({ ...CENTS, autoStartPlayers: 6 }).autoStartPlayers).toBe(6);
    expect(bad({ autoStartPlayers: 7 })).toThrow(ValidationError); // more than the 6 seats
    expect(bad({ autoStartPlayers: 1 })).toThrow(ValidationError);
    expect(assertValidTableConfig({ ...CENTS, title: '  Shark 0.01  ' }).title).toBe('Shark 0.01');
    expect(assertValidTableConfig({ ...CENTS, title: 'ש'.repeat(30) }).title).toHaveLength(30);
    expect(bad({ title: 'x'.repeat(31) })).toThrow(/at most 30/);
    expect(bad({ title: 'a\u0000b' })).toThrow(/invalid characters/);
    expect(bad({ title: 5 })).toThrow(ValidationError);
  });
});

describe('table money output', () => {
  it('returns exact cents plus display-only chip copies', () => {
    const v = tableMoneyView({
      smallBlindCents: 1n, bigBlindCents: 2n, buyInMinCents: 40n, buyInMaxCents: 200n,
      feeBps: 250, feeCapCents: 1n, anteCents: 0n,
    });
    expect(v).toEqual({
      smallBlindCents: 1, bigBlindCents: 2, buyInMinCents: 40, buyInMaxCents: 200,
      feeBps: 250, feeCapCents: 1, anteCents: 0,
      smallBlind: 0.01, bigBlind: 0.02, buyInMin: 0.4, buyInMax: 2, feeCap: 0.01, fee: 2.5,
    });
  });

  it('tableMoneyFromWholeChips writes both columns exactly and only the keys given', () => {
    expect(tableMoneyFromWholeChips({ smallBlind: 1, bigBlind: 2, buyInMin: 40, buyInMax: 800, fee: 5, feeCap: 3 })).toEqual({
      smallBlind: 1, smallBlindCents: 100n, bigBlind: 2, bigBlindCents: 200n,
      buyInMin: 40, buyInMinCents: 4000n, buyInMax: 800, buyInMaxCents: 80_000n,
      feeCap: 3, feeCapCents: 300n, fee: 5, feeBps: 500,
    });
    expect(tableMoneyFromWholeChips({ bigBlind: 2 })).toEqual({ bigBlind: 2, bigBlindCents: 200n });
    expect(() => tableMoneyFromWholeChips({ bigBlind: 0.5 })).toThrow();
  });
});
