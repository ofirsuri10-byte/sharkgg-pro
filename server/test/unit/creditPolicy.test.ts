import { describe, expect, it } from 'vitest';

import { presentCredit } from '../../src/services/creditPolicy';

describe('ClubGG blue C credit presentation', () => {
  it('hides credit from players', () => {
    expect(presentCredit('PLAYER', false, 500)).toEqual({
      creditVisible: false,
      creditUnlimited: false,
      creditCents: null,
    });
  });

  it('is Unlimited for the owner and the manager', () => {
    for (const role of ['OWNER', 'MASTER'] as const) {
      expect(presentCredit(role, true, 0)).toMatchObject({
        creditVisible: true,
        creditUnlimited: true,
        creditCents: null,
      });
    }
  });

  it('is a number for agents and super agents', () => {
    expect(presentCredit('AGENT', false, 5_108_565)).toEqual({
      creditVisible: true,
      creditUnlimited: false,
      creditCents: 5_108_565,
    });
    expect(presentCredit('SUPER_AGENT', false, 100)).toMatchObject({
      creditVisible: true,
      creditUnlimited: false,
      creditCents: 100,
    });
  });

  it('does not show a balance for someone who is not a member', () => {
    expect(presentCredit(null, false, 10).creditVisible).toBe(false);
  });
});
