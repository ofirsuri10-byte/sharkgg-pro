/**
 * Sprint 04 (ClubGG Advanced Options / Table Policies) validation, and the
 * client-IP rule the IP restriction uses.
 */
import { describe, expect, it } from 'vitest';

import { clientIpFrom } from '../../src/lib/clientIp';
import { ValidationError } from '../../src/services/errors';
import {
  allowedMaxPlayersFor,
  assertValidTableConfig,
  type CreateTableInput,
  parseRestrictions,
} from '../../src/services/TableService';

const BASE: CreateTableInput = {
  gameType: 'PLO4',
  maxPlayers: 6,
  actionTime: 15,
  smallBlindCents: 1,
  bigBlindCents: 2,
  buyInMinCents: 40,
  buyInMaxCents: 200,
  feeBps: 300,
};
const cfg = (extra: Record<string, unknown>) => assertValidTableConfig({ ...BASE, ...extra } as CreateTableInput);
const bad = (extra: Record<string, unknown>, msg: RegExp) => {
  expect(() => cfg(extra)).toThrow(ValidationError);
  expect(() => cfg(extra)).toThrow(msg);
};

describe('table policies (Sprint 04)', () => {
  it('defaults every new option to off', () => {
    expect(cfg({})).toMatchObject({
      isPrivate: false, hiLo: false, evCashout: false, recurring: false, noTurnNoShow: false, buyInAuth: false,
      callTimeMinutes: null, noRatholeHours: null, restrictions: [],
    });
  });

  it('accepts Private Game, explicit offs and the IP / Chatting restrictions', () => {
    expect(cfg({
      isPrivate: true, hiLo: false, evCashout: 'false', recurring: false, noTurnNoShow: false, buyInAuth: false,
      callTimeMinutes: null, noRatholeHours: '', restrictions: ['CHATTING', 'IP', 'IP'],
    })).toMatchObject({ isPrivate: true, evCashout: false, callTimeMinutes: null, noRatholeHours: null, restrictions: ['IP', 'CHATTING'] });
  });

  it('refuses options the engine does not play yet (never a fake success)', () => {
    bad({ hiLo: true }, /Hi-Lo is not supported yet/);
    bad({ evCashout: true }, /EV Cashout is not supported yet/);
    bad({ recurring: true }, /Recurring Table is not supported yet/);
    bad({ noTurnNoShow: 'true' }, /No Turn No Show is not supported yet/);
    bad({ buyInAuth: true }, /Buy-in Authorization is not supported yet/);
    bad({ callTimeMinutes: 60 }, /CallTime is not supported yet/);
    bad({ noRatholeHours: 2 }, /No Rathole is not supported yet/);
    bad({ restrictions: ['GPS'] }, /GPS restriction is not supported yet/);
    bad({ restrictions: ['IP', 'DEVICE'] }, /Device restriction is not supported yet/);
  });

  it('rejects malformed values', () => {
    bad({ isPrivate: 'yes' }, /isPrivate must be a boolean/);
    bad({ hiLo: 1 }, /hiLo must be a boolean/);
    bad({ callTimeMinutes: 45 }, /callTimeMinutes must be one of 30, 60, 90, 120/);
    bad({ noRatholeHours: 3 }, /noRatholeHours must be one of 1, 2, 4, 8/);
    bad({ noRatholeHours: 1.5 }, /noRatholeHours must be one of/);
    bad({ restrictions: 'IP' }, /restrictions must be a list/);
    bad({ restrictions: ['ip'] }, /restrictions must be a list/);
    bad({ restrictions: [1] }, /restrictions must be a list/);
    expect(() => parseRestrictions(Array(9).fill('IP'))).toThrow(/restrictions must be a list/);
  });

  it('PLO 4 / 5 / 6 Cards: seat counts follow the server rule (5 Cards 6-max, 6 Cards 5-max)', () => {
    expect(allowedMaxPlayersFor('PLO4' as never)).toEqual([6, 9]);
    expect(allowedMaxPlayersFor('PLO5' as never)).toEqual([6]); // one deck can't deal PLO5 to 9
    expect(allowedMaxPlayersFor('PLO6' as never)).toEqual([5]);
    expect(cfg({ gameType: 'PLO6', maxPlayers: 5 }).maxPlayers).toBe(5);
    bad({ gameType: 'PLO6', maxPlayers: 6 }, /PLO6 supports at most 5 players/);
  });
});

describe('clientIpFrom', () => {
  it('without trust proxy uses the socket address (IPv4-mapped prefix removed)', () => {
    expect(clientIpFrom('::ffff:10.0.0.5', '1.1.1.1', null)).toBe('10.0.0.5');
    expect(clientIpFrom(undefined, undefined, null)).toBeNull();
  });
  it('one trusted hop (Render) takes the address the proxy appended', () => {
    // Client-forged entries on the left are ignored.
    expect(clientIpFrom('10.0.0.1', '6.6.6.6, 203.0.113.7', 1)).toBe('203.0.113.7');
    expect(clientIpFrom('10.0.0.1', undefined, 1)).toBe('10.0.0.1');
  });
  it('trust = true takes the left-most address', () => {
    expect(clientIpFrom('10.0.0.1', '203.0.113.7, 10.0.0.2', true)).toBe('203.0.113.7');
  });
});
