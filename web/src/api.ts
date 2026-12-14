const BASE = (import.meta.env.VITE_API_URL ?? '').replace(/\/$/, '');

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function api<T>(
  path: string,
  opts: { method?: string; body?: unknown; token?: string | null } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${BASE}${path}`, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : null;
  if (!res.ok) {
    const message =
      data && typeof data === 'object' && 'message' in data && typeof data.message === 'string'
        ? data.message
        : res.statusText;
    throw new ApiError(res.status, message);
  }
  return data as T;
}

export interface PublicUser {
  id: string;
  email: string;
  nickname: string;
  role: string;
  avatarUri: string | null;
}

export interface AuthResult {
  token: string;
  expiresIn: number;
  user: PublicUser;
}

export interface MemberClub {
  clubId: string;
  displayId: string;
  name: string;
  role: string;
  memberCount: number;
  tableCount?: number;
  logoUri?: string | null;
}

export interface Membership {
  clubId: string;
  displayId: string;
  name: string;
  memberCount: number;
  tableCount: number;
  isMember: boolean;
  role: string | null;
  chipsCents: number;
  chips: number;
  badBeatJackpotCents: number;
  badBeatJackpot: number;
  level: number;
  maxMembers: number;
  logoUri: string | null;
  notice: string;
  creditVisible: boolean;
  creditUnlimited: boolean;
  creditCents: number | null;
  autoAcceptMembers: boolean;
}

/**
 * Accept a table from an API that predates the cents fields (the older server
 * sends whole chips + a whole-percent fee). Whole chips × 100 is exact, so
 * nothing is rounded. A server that sends the cents fields is used as is.
 */
export function normalizeTable(raw: ClubTable): ClubTable {
  if (Number.isSafeInteger(raw.smallBlindCents)) return raw;
  const legacy = raw as unknown as Record<string, unknown>;
  const cents = (k: string): number => {
    const v = Number(legacy[k] ?? 0);
    return Number.isFinite(v) ? Math.round(v * 100) : 0;
  };
  return {
    ...raw,
    smallBlindCents: cents('smallBlind'),
    bigBlindCents: cents('bigBlind'),
    buyInMinCents: cents('buyInMin'),
    buyInMaxCents: cents('buyInMax'),
    feeCapCents: cents('feeCap'),
    feeBps: cents('fee'),
    anteCents: 0,
    gameMode: 'REGULAR',
    boards: 1,
    autoStartPlayers: 2,
    title: '',
  };
}

/**
 * A club table. Money is exact integer cents (`*Cents`) and basis points
 * (`feeBps`, 500 = 5%). Always compute with those; the server's chip/percent
 * copies (`smallBlind`, `fee`, …) are display-only and not typed here on purpose.
 */
export interface ClubTable {
  id: string;
  gameType: 'NLH' | 'PLO4' | 'PLO5' | 'PLO6';
  smallBlindCents: number;
  bigBlindCents: number;
  buyInMinCents: number;
  buyInMaxCents: number;
  anteCents: number;
  feeBps: number;
  feeCapCents: number;
  maxPlayers: number;
  actionTime: number;
  gameMode: string;
  boards: number;
  autoStartPlayers: number;
  /** Table name from the Create Table form; "" = none. */
  title: string;
  /** Sprint 04: Advanced Options / Table Policies. */
  isPrivate: boolean;
  hiLo: boolean;
  evCashout: boolean;
  recurring: boolean;
  noTurnNoShow: boolean;
  buyInAuth: boolean;
  callTimeMinutes: number | null;
  noRatholeHours: number | null;
  /** IP / GPS / DEVICE / CHATTING */
  restrictions: string[];
  timeBank: boolean;
  isBadBeat: boolean;
  straddle: boolean;
  bombPot: boolean;
  runItMultiTime: boolean;
  insurance: boolean;
  status: string;
  maxSeats: number;
  seatedCount: number;
  handRunning: boolean;
  pinned: boolean;
  minVpip: number | null;
  variant: string;
  sessionEndsAt: string | null;
}

export interface MemberRow {
  membershipId: string;
  userId: string;
  role: string;
  chips: number;
  chipsCents: number;
  revenueShare: number;
  referrerId: string | null;
  joinedAt: string;
  creditVisible: boolean;
  creditUnlimited: boolean;
  creditCents: number | null;
  user: { id: string; nickname: string; avatarUri: string | null };
}

export interface Txn {
  id: string;
  userId: string;
  amount: number;
  amountCents: number;
  type: string;
  memo: string | null;
  createdAt: string;
  user?: { nickname: string };
  actor?: { nickname: string } | null;
}

export interface Deposit {
  id: string;
  memberId?: string;
  userId?: string;
  amount: number;
  status: string;
  createdAt: string;
  user?: { nickname: string };
}

export function socketUrl(): string {
  if (BASE) return BASE;
  if (typeof location !== 'undefined') return location.origin;
  return 'http://127.0.0.1:4000';
}

export interface ClubLevel {
  level: number;
  name: string;
  maxMembers: number;
  monthlyPriceCents: number;
  price: number;
}

/** Upload a club logo image (OWNER/ADMIN). Throws ApiError on any failure — never a silent success. */
export async function uploadClubLogo(token: string, clubId: string, image: Blob): Promise<{ clubId: string; logoUri: string }> {
  const fd = new FormData();
  fd.append('logo', image, image.type === 'image/png' ? 'logo.png' : 'logo.jpg');
  const res = await fetch(`${BASE}/api/clubs/${clubId}/logo`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message =
      data && typeof data === 'object' && 'message' in data && typeof data.message === 'string'
        ? data.message
        : res.statusText || 'Could not upload the logo';
    throw new ApiError(res.status, message);
  }
  return data as { clubId: string; logoUri: string };
}
