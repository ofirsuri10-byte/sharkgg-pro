/**
 * Fixed identities for the SharkGG demo club. Passwords are not stored here.
 * `seedSharkGG` hashes a random password unless `SEED_DEMO_PASSWORD` is set.
 * These accounts are sample data only. Opening a club in the app makes the
 * creator its owner; roles are assigned on the member roster, not by this seed.
 */
export const SHARKGG_CLUB_ID = 'sharkgg-pro-club';
export const SHARKGG_DISPLAY_ID = '547620';

export const DEMO_ACCOUNTS = {
  owner: {
    email: 'owner@sharkgg.club',
    phone: '+972500000101',
    nickname: 'Shark',
  },
  agent: {
    email: 'agent@sharkgg.club',
    phone: '+972500000102',
    nickname: 'Agent',
  },
  player: {
    email: 'player@sharkgg.club',
    phone: '+972500000103',
    nickname: 'Player',
  },
} as const;

export type DemoAccountKey = keyof typeof DEMO_ACCOUNTS;

export const DEMO_EMAILS = new Set(
  Object.values(DEMO_ACCOUNTS).map((a) => a.email),
);

export const SHARKGG_NOTICE = [
  'ברוכים הבאים למועדון SharkGG',
  '054-000-0001',
  '054-000-0002',
].join('\n');

/** Starting Bad Beat pool, integer cents (5,104.25 chips). */
export const SHARKGG_JACKPOT_CENTS = 510_425;
