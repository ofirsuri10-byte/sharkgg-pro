export function Logo() {
  return (
    <svg viewBox="0 0 64 64" aria-hidden>
      <defs>
        <radialGradient id="g" cx="40%" cy="35%" r="70%">
          <stop offset="0" stopColor="#1c3b22" />
          <stop offset="1" stopColor="#071008" />
        </radialGradient>
      </defs>
      <rect width="64" height="64" rx="10" fill="url(#g)" />
      <circle cx="32" cy="30" r="22" fill="none" stroke="#d4b56a" strokeWidth="1.6" />
      <rect x="16" y="14" width="14" height="18" rx="1.5" fill="#f4f4f2" transform="rotate(-12 23 23)" />
      <rect x="28" y="12" width="14" height="18" rx="1.5" fill="#f7f7f4" transform="rotate(8 35 21)" />
      <path d="M14 36c7-1 11-8 16-8 3 0 5 2 8 2 5 0 8-5 14-4" fill="none" stroke="#e7d7a1" strokeWidth="1.3" />
      <path d="M18 38c5-6 12-9 18-6 1 6-3 11-9 12-5 1-8-2-9-6z" fill="#0e2414" stroke="#f0e2b0" strokeWidth="1" />
      <circle cx="30" cy="34" r="1.1" fill="#f4e7b0" />
      <text x="32" y="58" textAnchor="middle" fill="#e7d7a1" fontSize="7" fontFamily="Roboto, sans-serif" fontWeight="700">
        SHARK
      </text>
    </svg>
  );
}

export function Chevron() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
      <path d="M15 5 L8 12 L15 19" />
    </svg>
  );
}

export function Bell() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
      <path d="M12 3a6 6 0 00-6 6v3.2L4.4 15.2A1 1 0 005.2 17h13.6a1 1 0 00.8-1.8L18 12.2V9a6 6 0 00-6-6zm0 18a2.4 2.4 0 002.3-1.7H9.7A2.4 2.4 0 0012 21z" />
    </svg>
  );
}

export function Share() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <circle cx="6" cy="12" r="2.2" />
      <circle cx="17" cy="7" r="2.2" />
      <circle cx="17" cy="17" r="2.2" />
      <path d="M8 11.2 L15 8 M8 13 L15 16" />
    </svg>
  );
}

export function People() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#8e8e93" strokeWidth="1.8">
      <circle cx="9" cy="8" r="3" />
      <path d="M3.5 19c.6-3 2.8-4.5 5.5-4.5S14 16 14.5 19" />
      <circle cx="17" cy="9" r="2.2" />
      <path d="M16 14.6c2.2.3 3.8 1.6 4.4 4.4" />
    </svg>
  );
}

export function CardsIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#8e8e93" strokeWidth="1.8">
      <rect x="7" y="3" width="12" height="16" rx="1.5" />
      <rect x="4" y="6" width="12" height="16" rx="1.5" />
    </svg>
  );
}

export function Pin() {
  return (
    <svg className="pin" viewBox="0 0 16 16" aria-hidden>
      <path d="M8 1.2l1.4 3.4 3.6.3-2.8 2.3.9 3.5L8 9.1 4.9 10.7l.9-3.5L3 4.9l3.6-.3z" fill="#d92d20" />
      <path d="M8 1.2l1.4 3.4-1.4.8z" fill="#ff8a7a" />
    </svg>
  );
}

export function CreditCoin() {
  return <span className="coin c">C</span>;
}
export function RedChip() {
  return <span className="coin r">●</span>;
}
