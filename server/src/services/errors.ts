/**
 * Domain errors shared by the service layer. Controllers / socket handlers can
 * `instanceof`-check these to map them onto HTTP status codes or socket error
 * payloads.
 */

export class ServiceError extends Error {
  constructor(message: string) {
    super(message);
    // `new.target` is the concrete subclass being constructed.
    this.name = new.target.name;
    Error.captureStackTrace?.(this, new.target);
  }
}

/** A referenced entity (user, club, membership, …) does not exist. */
export class NotFoundError extends ServiceError {
  constructor(
    readonly entity: string,
    readonly id: string,
  ) {
    super(`${entity} not found: ${id}`);
  }
}

/** The request is well-formed but violates a business rule. */
export class ValidationError extends ServiceError {}

/** A uniqueness / state conflict (e.g. username taken, already a member). */
export class ConflictError extends ServiceError {}

/** Authentication failed or is missing (bad credentials, invalid/expired token). */
export class UnauthorizedError extends ServiceError {
  constructor(message = 'unauthorized') {
    super(message);
  }
}

/**
 * The caller is authenticated but not allowed to perform this action
 * (e.g. not the OWNER of the club they're trying to administer).
 */
export class ForbiddenError extends ServiceError {
  constructor(message = 'forbidden') {
    super(message);
  }
}

/**
 * The caller is authenticated and allowed in principle, but lacks a paid
 * feature entitlement (e.g. `PLAYER_STATS`, a monthly store subscription).
 * Maps to HTTP 402; `code` + `feature` go in the JSON body (see
 * `errorBodyExtrasFor`) so clients can show a paywall instead of a generic error.
 */
export class EntitlementRequiredError extends ServiceError {
  readonly code = 'ENTITLEMENT_REQUIRED';
  constructor(readonly feature: string) {
    super(`this feature requires the ${feature} subscription`);
  }
}

/**
 * The action costs real money and no verified payment backs it (Sprint 23 —
 * e.g. a paid club-level upgrade). Maps to HTTP 402 with
 * `{ code: 'PAYMENT_REQUIRED' }` in the body. There is no payment provider
 * yet, so every paid change is refused unless dev-only mock payments are on
 * (`mockPaymentsAllowed()` in `lib/config.ts`).
 */
export class PaymentRequiredError extends ServiceError {
  readonly code = 'PAYMENT_REQUIRED';
  constructor(message = 'Payments coming soon') {
    super(message);
  }
}

/**
 * Machine-readable reasons a seat / buy-in / table action is refused (Sprint
 * 22). Sent as `code` on REST error bodies, on `server:tableError`, and in the
 * `client:sitDown` / `client:joinTable` acks — so the client can show the
 * exact reason ("seat taken", "not enough chips") instead of a generic error.
 */
export const TABLE_ERROR_HTTP_STATUS = {
  /** No such table (never existed, or deleted). */
  TABLE_NOT_FOUND: 404,
  /** Table exists but is paused / shutting down — not joinable. */
  TABLE_CLOSED: 409,
  /** Caller has no membership in the table's club. */
  NOT_CLUB_MEMBER: 403,
  /** Caller is banned from this club (Shark Guard). */
  BANNED: 403,
  /** `seatIndex` is not a seat of this table. */
  INVALID_SEAT: 400,
  /** The requested seat is occupied (by a player or a bot), or being claimed. */
  SEAT_TAKEN: 409,
  /** Every seat is occupied or being claimed. */
  TABLE_FULL: 409,
  /** Caller already holds (or is mid-claim on) a seat at this table. */
  ALREADY_SEATED: 409,
  /** Caller isn't seated (stand up / sit out / sit in without a seat). */
  NOT_SEATED: 409,
  /** `buyIn` isn't a positive whole number of cents. */
  INVALID_BUY_IN: 400,
  BELOW_MIN_BUYIN: 400,
  ABOVE_MAX_BUYIN: 400,
  /** Club balance doesn't cover the buy-in. */
  INSUFFICIENT_BALANCE: 402,
  /** Bad request shape (missing tableId, …). */
  BAD_REQUEST: 400,
  /** Rebuy (Sprint 24): `amountCents` / `targetCents` isn't a positive whole number of cents. */
  BAD_AMOUNT: 400,
  /** Rebuy: the stack would exceed the table's max buy-in. */
  ABOVE_TABLE_MAX: 409,
  /** Rebuy: club balance doesn't cover the amount (402, like `INSUFFICIENT_BALANCE`). */
  INSUFFICIENT_FUNDS: 402,
  /**
   * Reserved: rebuys requested while dealt into a hand are *queued* and
   * applied at hand end (`{ ok: true, queued: true }`), not refused.
   */
  HAND_IN_PROGRESS: 409,
  /** Pot-limit table: the raise-to exceeds `currentBet + pot after calling`. */
  RAISE_ABOVE_POT_LIMIT: 400,
  /**
   * `client:playerAction` answered a decision that is no longer open (its
   * `turnSeq` is not the current one — double tap, delayed packet). Nothing
   * was applied; the client should just re-read the state.
   */
  STALE_ACTION: 409,
  /**
   * Game Restriction "IP" (Sprint 04): another player at this table is
   * connected from the same IP address.
   */
  SAME_IP: 403,
} as const;

export type TableErrorCode = keyof typeof TABLE_ERROR_HTTP_STATUS;

/**
 * A refused seat / buy-in / table action with a stable `code`
 * (`TableErrorCode`) and a human-readable `message`. Maps to the HTTP status
 * in `TABLE_ERROR_HTTP_STATUS`; `code` goes in the JSON body
 * (`errorBodyExtrasFor`) and on socket error payloads.
 */
export class TableActionError extends ServiceError {
  constructor(
    readonly code: TableErrorCode,
    message: string,
  ) {
    super(message);
  }

  get httpStatus(): number {
    return TABLE_ERROR_HTTP_STATUS[this.code];
  }
}

/** Map a service error to an HTTP status code. Unknown errors → 500. */
export function httpStatusFor(err: unknown): number {
  if (err instanceof TableActionError) return err.httpStatus;
  if (err instanceof ValidationError) return 400;
  if (err instanceof UnauthorizedError) return 401;
  if (err instanceof EntitlementRequiredError) return 402;
  if (err instanceof PaymentRequiredError) return 402;
  if (err instanceof ForbiddenError) return 403;
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ConflictError) return 409;
  return 500;
}

/**
 * Machine-readable extras for an error's JSON body — the paywall fields of
 * `EntitlementRequiredError` and the `code` of a `TableActionError` /
 * `PaymentRequiredError`. Spread
 * into a route's error response.
 */
export function errorBodyExtrasFor(
  err: unknown,
): { code?: string; feature?: string } {
  if (err instanceof EntitlementRequiredError) {
    return { code: err.code, feature: err.feature };
  }
  if (err instanceof TableActionError || err instanceof PaymentRequiredError) {
    return { code: err.code };
  }
  return {};
}
