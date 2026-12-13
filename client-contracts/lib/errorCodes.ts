/**
 * Server error codes → calm, player-facing copy.
 *
 * The backend reports REST failures as `{ error, message, code }` (`error`
 * is the message string; older servers sent `{ error: { code, message } }`
 * or `{ error: 'ValidationError', message }`), and socket failures as a
 * `SeatAck` (`{ ok: false, error: { code, message } }`) or
 * `server:tableError` (`{ message, code? }`). Whatever the transport, call
 * `friendlyError(code, serverMessage)`: a known code gets fixed copy, an
 * unknown one falls back to the server's own message (capitalized), and
 * only when there's nothing at all does it use `fallback`.
 */
const MESSAGES: Record<string, string> = {
  SEAT_TAKEN: 'That seat was just taken — pick another one.',
  INSUFFICIENT_BALANCE: 'Insufficient balance for this buy-in.',
  BELOW_MIN_BUYIN: 'That amount is below the table minimum buy-in.',
  ABOVE_MAX_BUYIN: 'That amount is above the table maximum buy-in.',
  TABLE_FULL: 'This table is full.',
  ALREADY_SEATED: 'You are already seated at this table.',
  TABLE_NOT_FOUND: 'This table is no longer available.',
  NOT_CLUB_MEMBER: 'You need to be a member of this club to sit down.',
  NOT_SEATED: 'You are not seated at this table.',
  INVALID_SEAT: 'That seat does not exist at this table.',
  INVALID_BUY_IN: 'Enter a valid buy-in amount.',
  BANNED: 'You are banned from this club.',
  ENTITLEMENT_REQUIRED: 'This feature needs an upgrade.',
  PAYMENT_REQUIRED: 'Payments coming soon — paid club levels aren’t available yet.',
  // Deposit requests (Sprint 23).
  DEPOSIT_PENDING: 'You already have a pending chip request.',
  DEPOSIT_NOT_FOUND: 'That request no longer exists.',
  DEPOSIT_ALREADY_RESOLVED: 'That request was already handled.',
  DEPOSIT_OWN_REQUEST: 'You can’t approve or reject your own chip request.',
  DEPOSIT_NOT_IN_DOWNLINE: 'That request is no longer available or isn’t in your downline.',
  NOT_IN_DOWNLINE: 'That player isn’t in your downline.',
  FORBIDDEN: 'You don’t have permission to do that.',
  // Rebuy / top-up (Sprint 24).
  BAD_AMOUNT: 'Enter a valid top-up amount.',
  ABOVE_TABLE_MAX: 'That would put your stack above the table maximum.',
  INSUFFICIENT_FUNDS: 'Not enough chips in your club balance.',
  HAND_IN_PROGRESS: 'You can top up once this hand is over.',
  // A tap that answered a decision which is already over (audit E2).
  STALE_ACTION: 'The action moved on — check the table and act again.',
};

/** The server's "paid feature, no payments yet" refusal (HTTP 402 `PAYMENT_REQUIRED`). */
export const PAYMENTS_COMING_SOON = 'Payments coming soon';

export function isPaymentRequired(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: unknown; code?: unknown };
  return e.code === 'PAYMENT_REQUIRED' || (e.status === 402 && e.code !== 'ENTITLEMENT_REQUIRED');
}

const CLASS_NAME_RE = /^[A-Z][A-Za-z]*Error$/;

function capitalize(s: string): string {
  return s.length > 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

export function friendlyError(
  code: string | null | undefined,
  serverMessage: string | null | undefined,
  fallback = 'Something went wrong. Please try again.',
): string {
  if (code && MESSAGES[code]) return MESSAGES[code];
  if (serverMessage && serverMessage.trim().length > 0) return capitalize(serverMessage.trim());
  return fallback;
}

/**
 * Pull `{ code, message }` out of any error body shape the server uses:
 * `{ error: 'message', message, code }`, `{ error: { code, message } }`
 * (also the `SeatAck` failure shape), `{ code, message }` or a bare string.
 */
export function parseErrorBody(data: unknown): { code: string | null; message: string | null } {
  if (typeof data === 'string') return { code: null, message: data || null };
  if (!data || typeof data !== 'object') return { code: null, message: null };
  const rec = data as Record<string, unknown>;
  const nested = rec.error;
  if (nested && typeof nested === 'object') {
    const n = nested as Record<string, unknown>;
    return {
      code: typeof n.code === 'string' ? n.code : typeof rec.code === 'string' ? rec.code : null,
      message:
        typeof n.message === 'string' && n.message
          ? n.message
          : typeof rec.message === 'string' && rec.message
            ? rec.message
            : null,
    };
  }
  const errorText = typeof nested === 'string' ? nested.trim() : '';
  return {
    code: typeof rec.code === 'string' ? rec.code : null,
    message:
      typeof rec.message === 'string' && rec.message
        ? rec.message
        : // `error` is the message itself — unless it's an old bare class
          // name like `'ValidationError'`, which isn't copy.
          errorText && !CLASS_NAME_RE.test(errorText)
          ? errorText
          : null,
  };
}
