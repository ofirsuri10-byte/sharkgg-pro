import { afterEach, describe, expect, it, vi } from 'vitest';

import { mockPaymentsAllowed } from '../../src/lib/config';
import { assertLevelPaymentVerified } from '../../src/services/ClubLevelService';
import {
  errorBodyExtrasFor,
  httpStatusFor,
  PaymentRequiredError,
} from '../../src/services/errors';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('mockPaymentsAllowed — dev-only switch', () => {
  it.each([
    [{ ALLOW_MOCK_PAYMENTS: 'true', NODE_ENV: 'development', RENDER: '' }, true],
    [{ ALLOW_MOCK_PAYMENTS: 'TRUE', NODE_ENV: 'test', RENDER: '' }, true],
    [{ ALLOW_MOCK_PAYMENTS: 'true', NODE_ENV: 'production', RENDER: '' }, false],
    [{ ALLOW_MOCK_PAYMENTS: 'true', NODE_ENV: 'development', RENDER: 'true' }, false],
    [{ ALLOW_MOCK_PAYMENTS: '1', NODE_ENV: 'development', RENDER: '' }, false],
    [{ ALLOW_MOCK_PAYMENTS: '', NODE_ENV: 'development', RENDER: '' }, false],
  ])('%o ⇒ %s', (env, expected) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    expect(mockPaymentsAllowed()).toBe(expected);
  });
});

describe('assertLevelPaymentVerified', () => {
  const level3 = { level: 3, monthlyPriceCents: 5_900 };

  it('no provider ⇒ 402 PAYMENT_REQUIRED "Payments coming soon"', () => {
    vi.stubEnv('ALLOW_MOCK_PAYMENTS', '');
    let caught: unknown;
    try {
      assertLevelPaymentVerified('club', level3);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PaymentRequiredError);
    expect(httpStatusFor(caught)).toBe(402);
    expect(errorBodyExtrasFor(caught)).toEqual({ code: 'PAYMENT_REQUIRED' });
    expect((caught as Error).message).toBe('Payments coming soon');
  });

  it('refused in production even with ALLOW_MOCK_PAYMENTS=true', () => {
    vi.stubEnv('ALLOW_MOCK_PAYMENTS', 'true');
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => assertLevelPaymentVerified('club', level3)).toThrow(PaymentRequiredError);
  });

  it('dev mock payment passes (and is logged)', () => {
    vi.stubEnv('ALLOW_MOCK_PAYMENTS', 'true');
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('RENDER', '');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => assertLevelPaymentVerified('club', level3)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('MOCK payment'));
  });
});
