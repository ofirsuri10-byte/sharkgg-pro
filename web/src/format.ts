/** Integer cents → lobby balance. Whole chips stay whole; fractions keep 2 decimals. */
export function formatCents(cents: number | null | undefined): string {
  const n = (cents ?? 0) / 100;
  if (!Number.isFinite(n)) return '0';
  if (Number.isInteger(n)) return n.toLocaleString('en-US');
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatChips(chips: number | null | undefined): string {
  const n = chips ?? 0;
  if (!Number.isFinite(n)) return '0';
  if (Number.isInteger(n)) return n.toLocaleString('en-US');
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Blinds given in integer cents → "0.01/0.02", "1/2". Display only. */
export function formatBlinds(sbCents: number, bbCents: number): string {
  return `${formatCents(sbCents)}/${formatCents(bbCents)}`;
}

export function countdown(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'Unlimited';
  const ms = new Date(iso).getTime() - now;
  if (!Number.isFinite(ms) || ms <= 0) return '00:00:00';
  const s = Math.floor(ms / 1000);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}`;
}

export function roleBadge(role: string | null | undefined): string | null {
  switch (role) {
    case 'OWNER':
      return 'C';
    case 'MASTER':
      return 'M';
    case 'SUPER_AGENT':
      return 'SA';
    case 'AGENT':
      return 'A';
    default:
      return null;
  }
}

export function roleLabel(role: string | null | undefined): string {
  switch (role) {
    case 'OWNER':
      return 'Owner';
    case 'MASTER':
      return 'Master';
    case 'SUPER_AGENT':
      return 'Super Agent';
    case 'AGENT':
      return 'Agent';
    case 'PLAYER':
      return 'Player';
    default:
      return 'Guest';
  }
}
