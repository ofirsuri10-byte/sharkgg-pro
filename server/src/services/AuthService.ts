import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Prisma, type User, type UserRole } from '@prisma/client';

import { config } from '../lib/config';
import { prisma } from '../lib/prisma';
import { ConflictError, UnauthorizedError, ValidationError } from './errors';

/**
 * AuthService — email/password auth issuing signed JWTs.
 *
 * Registration collects `email` + `phoneNumber` (both unique) and a public
 * `nickname` shown at the tables. Passwords are bcrypt-hashed (cost 12). Tokens
 * carry `{ sub, nickname, role }` and are verified by both the REST routes and
 * the Socket.io handshake.
 */

const BCRYPT_COST = 12;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NICKNAME_RE = /^[A-Za-z0-9 _-]{2,24}$/;
const MIN_PASSWORD_LENGTH = 8;

/** A bcrypt hash of a random value, compared against on unknown-user logins so
 *  the response time doesn't reveal whether the account exists. */
let dummyHashPromise: Promise<string> | null = null;
function dummyHash(): Promise<string> {
  dummyHashPromise ??= bcrypt.hash('nonexistent-user-placeholder', BCRYPT_COST);
  return dummyHashPromise;
}

export interface AuthTokenPayload {
  /** user id */
  sub: string;
  nickname: string;
  role: UserRole;
  /** Expiry, epoch seconds (JWT `exp` claim). Present on verify, not on sign. */
  exp?: number;
}

export interface PublicUser {
  id: string;
  email: string;
  phoneNumber: string;
  nickname: string;
  role: UserRole;
  /** Public avatar URL (same storage backend as club logos). Null until set. */
  avatarUri: string | null;
  /** Id of a client-bundled preset avatar. Mutually exclusive with `avatarUri`. */
  avatarDefaultId: string | null;
}

export interface AuthResult {
  token: string;
  /** seconds until the token expires */
  expiresIn: number;
  user: PublicUser;
}

export interface RegisterInput {
  email: string;
  phoneNumber: string;
  nickname: string;
  password: string;
}

/* -------------------------------------------------------------------------- */
/*  register / login                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Create a new account and return a fresh session token.
 * @throws {ValidationError} bad email / phone / nickname / password.
 * @throws {ConflictError}   email or phone number already registered.
 */
export async function register(input: RegisterInput): Promise<AuthResult> {
  const email = normalizeEmail(input.email);
  const phoneNumber = normalizePhone(input.phoneNumber);
  const nickname = String(input.nickname ?? '').trim();

  assertValidRegistration(email, phoneNumber, nickname, input.password);

  const passwordHash = await bcrypt.hash(input.password, BCRYPT_COST);

  let user: User;
  try {
    user = await prisma.user.create({
      data: { email, phoneNumber, nickname, passwordHash },
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      const target = (err.meta?.target as string[] | undefined)?.join(', ') ?? '';
      const what = target.includes('phone') ? 'phone number' : 'email';
      throw new ConflictError(`that ${what} is already registered`);
    }
    throw err;
  }

  return issueToken(user);
}

/**
 * Verify credentials and return a session token. Login is by email.
 * @throws {UnauthorizedError} unknown account or wrong password.
 */
export async function login(
  email: string,
  password: string,
): Promise<AuthResult> {
  const normalized = normalizeEmail(email);

  const user = await prisma.user.findUnique({
    where: { email: normalized },
  });

  // Always run one bcrypt comparison so timing doesn't leak account existence.
  const ok = await bcrypt.compare(
    password,
    user?.passwordHash ?? (await dummyHash()),
  );

  if (!user || !ok) {
    throw new UnauthorizedError('invalid email or password');
  }

  return issueToken(user);
}

/* -------------------------------------------------------------------------- */
/*  token verification                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Verify a JWT and return its payload.
 * @throws {UnauthorizedError} missing, malformed, tampered, or expired token.
 */
export function verifyToken(token: string): AuthTokenPayload {
  if (!token) {
    throw new UnauthorizedError('missing token');
  }

  let decoded: string | jwt.JwtPayload;
  try {
    decoded = jwt.verify(token, config.jwtSecret);
  } catch {
    throw new UnauthorizedError('invalid or expired token');
  }

  if (
    typeof decoded === 'string' ||
    typeof decoded.sub !== 'string' ||
    typeof decoded.nickname !== 'string' ||
    typeof decoded.role !== 'string'
  ) {
    throw new UnauthorizedError('malformed token payload');
  }

  return {
    sub: decoded.sub,
    nickname: decoded.nickname,
    role: decoded.role as UserRole,
    exp: typeof decoded.exp === 'number' ? decoded.exp : undefined,
  };
}

/* -------------------------------------------------------------------------- */
/*  helpers                                                                   */
/* -------------------------------------------------------------------------- */

function issueToken(user: User): AuthResult {
  const payload: AuthTokenPayload = {
    sub: user.id,
    nickname: user.nickname,
    role: user.role,
  };
  const token = jwt.sign(payload, config.jwtSecret, {
    expiresIn: config.jwtExpiresInSeconds,
  });
  return {
    token,
    expiresIn: config.jwtExpiresInSeconds,
    user: toPublicUser(user),
  };
}

export function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    email: user.email,
    phoneNumber: user.phoneNumber,
    nickname: user.nickname,
    role: user.role,
    avatarUri: user.avatarUri,
    avatarDefaultId: user.avatarDefaultId,
  };
}

function normalizeEmail(email: string): string {
  return String(email ?? '').trim().toLowerCase();
}

/** Keep a leading `+` and digits only. */
function normalizePhone(phone: string): string {
  const raw = String(phone ?? '').trim();
  const plus = raw.startsWith('+') ? '+' : '';
  return plus + raw.replace(/[^\d]/g, '');
}

function assertValidRegistration(
  email: string,
  phoneNumber: string,
  nickname: string,
  password: unknown,
): void {
  if (!EMAIL_RE.test(email)) {
    throw new ValidationError('a valid email address is required');
  }
  const digits = phoneNumber.replace(/[^\d]/g, '');
  if (digits.length < 7 || digits.length > 15) {
    throw new ValidationError('a valid phone number is required');
  }
  if (!NICKNAME_RE.test(nickname)) {
    throw new ValidationError(
      'nickname must be 2–24 chars (letters, digits, space, _ or -)',
    );
  }
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new ValidationError(
      `password must be at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  }
}
