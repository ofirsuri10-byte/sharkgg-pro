import type { ClubRole } from '@prisma/client';

/**
 * How Blue `C` Credit is shown. Players never see it. Owner and Manager
 * (MASTER) are Unlimited. Super Agent and Agent see a numeric balance.
 * `creditUnlimited` on the row wins for any non-player (a grant never turns
 * an owner back into a number).
 */
export interface CreditPresentation {
  /** False for players — the client must not render a blue pill. */
  creditVisible: boolean;
  /** True ⇒ render the word Unlimited and do not debit credit. */
  creditUnlimited: boolean;
  /** Null when hidden or unlimited. Otherwise integer cents. */
  creditCents: number | null;
}

export function creditUnlimitedForRole(role: ClubRole): boolean {
  return role === 'OWNER' || role === 'MASTER';
}

export function presentCredit(
  role: ClubRole | null | undefined,
  creditUnlimited: boolean,
  creditCents: number,
): CreditPresentation {
  if (role == null || role === 'PLAYER') {
    return { creditVisible: false, creditUnlimited: false, creditCents: null };
  }
  if (creditUnlimited || creditUnlimitedForRole(role)) {
    return { creditVisible: true, creditUnlimited: true, creditCents: null };
  }
  return { creditVisible: true, creditUnlimited: false, creditCents };
}
