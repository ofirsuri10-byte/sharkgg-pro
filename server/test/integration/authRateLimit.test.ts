/**
 * Login / register rate limiting (in-memory) on the real auth router, and the
 * production gate on dev tooling.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { config, devToolsAllowed } from '../../src/lib/config';
import { prisma } from '../../src/lib/prisma';
import { _resetAuthRateLimits, AUTH_RATE_LIMITS, authRouter } from '../../src/routes/auth';
import { type HttpHarness, newTag, startApi } from './helpers';

const tag = newTag('rl');
let api: HttpHarness;

beforeAll(async () => {
  api = await startApi([['/api/auth', authRouter]], '/api/auth');
});
beforeEach(() => _resetAuthRateLimits());
afterAll(async () => {
  _resetAuthRateLimits();
  await api.close();
  await prisma.$disconnect();
});

const login = (email: string, password = 'wrong-password') =>
  api.call('POST', '/login', undefined, { email, password });

describe('auth rate limiting', () => {
  it('login: the 11th attempt on one account within the window is refused with 429 + Retry-After info', async () => {
    const email = `${tag}-victim@example.test`;
    for (let i = 0; i < AUTH_RATE_LIMITS.loginPerAccount.max; i++) {
      expect((await login(email)).status, `attempt ${i + 1}`).toBe(401);
    }
    const blocked = await login(email);
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({ error: 'RateLimitError', code: 'RATE_LIMITED' });
    expect(blocked.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.body.retryAfterSeconds).toBeLessThanOrEqual(15 * 60);
    // Same account, different letter case / spacing: same bucket.
    expect((await login(`  ${email.toUpperCase()} `)).status).toBe(429);
    // A different account from the same address is still allowed…
    expect((await login(`${tag}-other@example.test`)).status).toBe(401);
  });

  it('login: the correct password is refused too once the account is locked out (no bypass)', async () => {
    const email = `${tag}-real@example.test`;
    const reg = await api.call('POST', '/register', undefined, {
      email,
      phoneNumber: `+97250${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
      nickname: `${tag}real`.slice(0, 16),
      password: 'Correct-Horse-9',
    });
    expect(reg.status).toBe(201);
    expect((await login(email, 'Correct-Horse-9')).status).toBe(200);
    for (let i = 0; i < AUTH_RATE_LIMITS.loginPerAccount.max - 1; i++) await login(email);
    expect((await login(email, 'Correct-Horse-9')).status).toBe(429);
    _resetAuthRateLimits(); // window over
    expect((await login(email, 'Correct-Horse-9')).status).toBe(200);
  });

  it('login: spraying many accounts from one address hits the per-IP limit', async () => {
    for (let i = 0; i < AUTH_RATE_LIMITS.loginPerIp.max; i++) {
      expect((await login(`${tag}-spray${i}@example.test`)).status).toBe(401);
    }
    expect((await login(`${tag}-spray-last@example.test`)).status).toBe(429);
  });

  it('register: more than 10 sign-ups per hour from one address are refused before any account is created', async () => {
    const before = await prisma.user.count();
    for (let i = 0; i < AUTH_RATE_LIMITS.registerPerIp.max; i++) {
      // Invalid bodies count too — the limiter runs first.
      expect((await api.call('POST', '/register', undefined, { email: 'x' })).status).toBe(400);
    }
    const blocked = await api.call('POST', '/register', undefined, {
      email: `${tag}-spam@example.test`,
      phoneNumber: '+972501234567',
      nickname: 'spam',
      password: 'Correct-Horse-9',
    });
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
    expect(await prisma.user.count()).toBe(before);
  });
});

describe('dev tools stay off in production', () => {
  it('devToolsAllowed() is false whenever NODE_ENV=production or RENDER is set', () => {
    const prevEnv = process.env.NODE_ENV;
    expect(config.isProd).toBe(false);
    expect(devToolsAllowed()).toBe(true); // test process
    try {
      process.env.NODE_ENV = 'production';
      expect(devToolsAllowed()).toBe(false);
      process.env.NODE_ENV = prevEnv;
      process.env.RENDER = 'true';
      expect(devToolsAllowed()).toBe(false);
    } finally {
      process.env.NODE_ENV = prevEnv;
      delete process.env.RENDER;
    }
    expect(devToolsAllowed()).toBe(true);
  });
});
