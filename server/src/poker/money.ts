/**
 * Money units — the one place amounts are converted.
 *
 * Every amount inside the server — engine stacks/bets/pots/rake, the club
 * wallet (`ClubMember.chipsCents`), `TransactionLedger.amountCents`,
 * `Ledger.*Cents`, deposit requests, settlements — is an integer number of
 * **cents** (minor units): 1,844.54 chips = 184454. Arithmetic is
 * integer-only, so it can never drift; nothing multiplies money by a float.
 *
 * The only non-cent values left are:
 *   • table **config** columns (`Table.smallBlind/bigBlind/buyInMin/buyInMax/
 *     feeCap`) — whole chips by definition, lifted with `chipsToCents`;
 *   • REST *display* fields (`chips`, `amount`, …) kept for older clients —
 *     produced only by `centsToChipAmount`, always next to a `*Cents` field;
 *   • REST *inputs* in chips (`amount: "714.11"`) — parsed only by
 *     `parseChipAmountToCents`, which rejects anything finer than a cent
 *     instead of rounding it.
 */

/** Minor units (cents) per whole chip. */
export const CENTS_PER_CHIP = 100;

/** Whole chips (table config) → cents. */
export function chipsToCents(chips: number): number {
  if (!Number.isSafeInteger(chips)) {
    throw new Error(`chip amount must be a whole number, got ${chips}`);
  }
  return chips * CENTS_PER_CHIP;
}

/**
 * A DB `BigInt` cents value (Prisma returns `bigint`) → a JS integer number of
 * cents. Throws rather than lose precision past 2^53 (≈ 90 trillion chips).
 */
export function centsFromDb(value: bigint | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(n) || (typeof value === 'bigint' && BigInt(n) !== value)) {
    throw new Error(`cents value out of safe range: ${String(value)}`);
  }
  return n;
}

/**
 * Cents → a chip amount for REST **display** only: `71411` → `714.11`. The
 * result is the nearest double to an exact 2-decimal value, so it serializes
 * as exactly `714.11` in JSON — but never compute with it; compute in cents.
 */
export function centsToChipAmount(cents: number): number {
  if (!Number.isSafeInteger(cents)) {
    throw new Error(`cents must be a whole number, got ${cents}`);
  }
  return cents / CENTS_PER_CHIP;
}

const CHIP_AMOUNT_RE = /^(-)?(\d+)(?:\.(\d{1,2}))?$/;

/**
 * Parse a chip amount from a REST body — a JSON number (`714.11`) or a
 * string (`"714.11"`, `"-50"`) — into exact integer cents, using string
 * arithmetic only. Returns `null` for anything that isn't a plain decimal with
 * at most 2 fraction digits (sub-cent amounts are rejected, never rounded).
 */
export function parseChipAmountToCents(value: unknown): number | null {
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    text = String(value); // shortest round-trip repr: 714.11 → "714.11"
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    return null;
  }
  const m = CHIP_AMOUNT_RE.exec(text);
  if (!m) return null;
  const whole = Number(m[2]);
  const frac = Number((m[3] ?? '').padEnd(2, '0'));
  const cents = whole * CENTS_PER_CHIP + frac;
  if (!Number.isSafeInteger(cents)) return null;
  return m[1] ? -cents : cents;
}

/**
 * Parse an integer-cents value from untrusted input (JSON number or
 * all-digits string, optional leading `-`). Returns `null` otherwise.
 */
export function parseCents(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/**
 * `percent`% of `cents`, rounded **down** to the cent (integer-only, via
 * BigInt). Used for rake-share commissions: a fraction of a cent can't be
 * paid, so it stays with whoever is next up the chain (ultimately the house).
 */
export function percentOfCents(cents: number, percent: number): number {
  assertCents(cents);
  if (!Number.isSafeInteger(percent) || percent < 0 || percent > 100) {
    throw new Error(`percent must be a whole number 0–100, got ${percent}`);
  }
  return Number((BigInt(cents) * BigInt(percent)) / 100n);
}

/** Throws unless `value` is a safe, non-negative integer number of cents. */
export function assertCents(value: number, label = 'amount'): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative whole number of cents, got ${value}`);
  }
}

/** `361` → `"3.61"`, `184454` → `"1844.54"` (no grouping — for logs / messages / string fields). */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / CENTS_PER_CHIP);
  const frac = String(abs % CENTS_PER_CHIP).padStart(2, '0');
  return `${sign}${whole}.${frac}`;
}
