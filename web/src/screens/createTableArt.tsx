/**
 * Banner artwork for the Create New Table game picker (NLH / PLO / 6+).
 * Inline SVG so it stays sharp at any DPR and needs no image requests.
 * Every gradient id is prefixed per banner so the three SVGs never clash.
 */

type ChipProps = { p: string; x: number; y: number; r: number; tone: 'green' | 'gold' | 'blue' | 'red'; tilt?: number };

const CHIP_TONES: Record<ChipProps['tone'], [string, string, string]> = {
  // face light, face dark, edge stripe
  green: ['#3fd27f', '#0d7a3c', '#e9fff2'],
  gold: ['#ffe17a', '#c98a12', '#fff8dc'],
  blue: ['#5aa2ff', '#1446a8', '#eaf3ff'],
  red: ['#ff6a4d', '#a8140a', '#fff1ea'],
};

/** A slightly tilted 3D poker chip: side band, striped face rim, inner inlay. */
function Chip({ p, x, y, r, tone, tilt = 0.62 }: ChipProps) {
  const [light, dark, stripe] = CHIP_TONES[tone];
  const ry = r * tilt;
  const h = r * 0.32;
  const id = `${p}-chip-${tone}`;
  return (
    <g>
      <defs>
        <radialGradient id={id} cx="35%" cy="30%" r="80%">
          <stop offset="0" stopColor={light} />
          <stop offset="1" stopColor={dark} />
        </radialGradient>
      </defs>
      <ellipse cx={x} cy={y + h + 1.5} rx={r * 1.02} ry={ry} fill="rgba(0,0,0,.35)" />
      <path d={`M${x - r} ${y} v${h} a${r} ${ry} 0 0 0 ${2 * r} 0 v${-h} z`} fill={dark} />
      <path
        d={`M${x - r} ${y} v${h} a${r} ${ry} 0 0 0 ${2 * r} 0 v${-h}`}
        fill="none" stroke={stripe} strokeWidth={h * 0.9} strokeDasharray={`${r * 0.32} ${r * 0.42}`} opacity=".85"
        transform={`translate(0 ${h / 2})`}
      />
      <ellipse cx={x} cy={y} rx={r} ry={ry} fill={`url(#${id})`} />
      <ellipse cx={x} cy={y} rx={r * 0.86} ry={ry * 0.86} fill="none" stroke={stripe} strokeWidth={r * 0.2} strokeDasharray={`${r * 0.36} ${r * 0.5}`} />
      <ellipse cx={x} cy={y} rx={r * 0.55} ry={ry * 0.55} fill={dark} opacity=".55" />
      <ellipse cx={x} cy={y} rx={r * 0.55} ry={ry * 0.55} fill="none" stroke={stripe} strokeWidth=".8" opacity=".7" />
      <ellipse cx={x - r * 0.25} cy={y - ry * 0.4} rx={r * 0.38} ry={ry * 0.18} fill="#fff" opacity=".28" />
    </g>
  );
}

type CardProps = { p: string; x: number; y: number; rot: number; rank: string; suit: '♠' | '♥' | '♦' | '♣'; w?: number };

/** A playing card face, pivoting around its bottom centre. */
function Card({ p, x, y, rot, rank, suit, w = 50 }: CardProps) {
  const h = w * 1.4;
  const red = suit === '♥' || suit === '♦';
  const ink = red ? '#d3192b' : '#16181c';
  return (
    <g transform={`rotate(${rot} ${x} ${y})`}>
      <rect x={x - w / 2 + 2} y={y - h + 3} width={w} height={h} rx={w * 0.1} fill="rgba(0,0,0,.4)" />
      <rect x={x - w / 2} y={y - h} width={w} height={h} rx={w * 0.1} fill={`url(#${p}-card)`} stroke="#c9ccd2" strokeWidth=".6" />
      <text x={x - w / 2 + w * 0.1} y={y - h + w * 0.34} fontSize={w * 0.3} fontWeight="700" fill={ink} fontFamily="Roboto, Arial, sans-serif">{rank}</text>
      <text x={x - w / 2 + w * 0.1} y={y - h + w * 0.6} fontSize={w * 0.24} fill={ink} fontFamily="Arial, sans-serif">{suit}</text>
      <text x={x + w * 0.06} y={y - h * 0.18} fontSize={w * 0.62} fill={ink} textAnchor="middle" fontFamily="Arial, sans-serif">{suit}</text>
    </g>
  );
}

/** Shared gradients: card face + oval table felt / rail. */
function Defs({ p, felt, feltDark }: { p: string; felt: string; feltDark: string }) {
  return (
    <defs>
      <linearGradient id={`${p}-card`} x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#ffffff" />
        <stop offset="1" stopColor="#e6e8ec" />
      </linearGradient>
      <radialGradient id={`${p}-felt`} cx="50%" cy="35%" r="70%">
        <stop offset="0" stopColor={felt} />
        <stop offset="1" stopColor={feltDark} />
      </radialGradient>
      <linearGradient id={`${p}-rail`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#4a3524" />
        <stop offset=".5" stopColor="#24170e" />
        <stop offset="1" stopColor="#100904" />
      </linearGradient>
    </defs>
  );
}

function Table({ p, cx, cy, rx, ry }: { p: string; cx: number; cy: number; rx: number; ry: number }) {
  return (
    <g>
      <ellipse cx={cx} cy={cy + 8} rx={rx + 4} ry={ry + 4} fill="rgba(0,0,0,.35)" />
      <ellipse cx={cx} cy={cy} rx={rx} ry={ry} fill={`url(#${p}-rail)`} />
      <ellipse cx={cx} cy={cy - 2} rx={rx - 11} ry={ry - 9} fill={`url(#${p}-felt)`} />
      <ellipse cx={cx} cy={cy - 2} rx={rx - 22} ry={ry - 17} fill="none" stroke="rgba(255,255,255,.16)" strokeWidth="1.2" />
    </g>
  );
}

export function NlhArt() {
  const p = 'nlh';
  return (
    <svg className="ctp-art" viewBox="0 0 240 154" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
      <Defs p={p} felt="#2fbf68" feltDark="#0b5e2f" />
      <Table p={p} cx={150} cy={142} rx={128} ry={52} />
      <Chip p={p} x={58} y={136} r={15} tone="gold" />
      <Chip p={p} x={226} y={120} r={16} tone="green" />
      <Card p={p} x={128} y={128} rot={-14} rank="A" suit="♠" w={52} />
      <Card p={p} x={160} y={128} rot={11} rank="A" suit="♦" w={52} />
      <Chip p={p} x={96} y={126} r={13} tone="green" />
      <Chip p={p} x={198} y={142} r={14} tone="gold" />
      <Chip p={p} x={232} y={34} r={13} tone="gold" />
      <Chip p={p} x={86} y={30} r={10} tone="green" />
    </svg>
  );
}

export function PloArt() {
  const p = 'plo';
  return (
    <svg className="ctp-art" viewBox="0 0 240 154" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
      <Defs p={p} felt="#3b8cff" feltDark="#0b3a92" />
      <Table p={p} cx={150} cy={142} rx={128} ry={52} />
      <Chip p={p} x={52} y={138} r={15} tone="blue" />
      <Card p={p} x={112} y={130} rot={-24} rank="K" suit="♥" w={46} />
      <Card p={p} x={134} y={126} rot={-8} rank="A" suit="♥" w={46} />
      <Card p={p} x={158} y={126} rot={8} rank="K" suit="♠" w={46} />
      <Card p={p} x={180} y={130} rot={24} rank="A" suit="♠" w={46} />
      <Chip p={p} x={84} y={128} r={12} tone="gold" />
      <Chip p={p} x={214} y={140} r={15} tone="blue" />
      <Chip p={p} x={234} y={30} r={13} tone="gold" />
      <Chip p={p} x={92} y={24} r={9} tone="blue" />
    </svg>
  );
}

export function ShortArt() {
  const p = 'six';
  return (
    <svg className="ctp-art" viewBox="0 0 240 154" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
      <Defs p={p} felt="#ff7a3d" feltDark="#9c1a08" />
      <defs>
        <linearGradient id={`${p}-gold`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff3b0" />
          <stop offset=".35" stopColor="#ffc93c" />
          <stop offset=".7" stopColor="#f08a14" />
          <stop offset="1" stopColor="#b5500a" />
        </linearGradient>
        <linearGradient id={`${p}-side`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#b4440a" />
          <stop offset="1" stopColor="#5e1a03" />
        </linearGradient>
        <linearGradient id={`${p}-back`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#e0322a" />
          <stop offset="1" stopColor="#8a0d0a" />
        </linearGradient>
      </defs>
      {/* card deck behind the numeral */}
      <g transform="rotate(14 205 100)">
        {[6, 4, 2, 0].map((d) => (
          <rect key={d} x={180 + d} y={56 - d} width={50} height={70} rx={5} fill={d ? '#f1f1f1' : `url(#${p}-back)`} stroke="#fff" strokeWidth={d ? 0.6 : 2} />
        ))}
        <rect x={186} y={62} width={38} height={58} rx={3} fill="none" stroke="rgba(255,255,255,.5)" strokeWidth="1" />
      </g>
      <Chip p={p} x={70} y={134} r={15} tone="red" />
      <Chip p={p} x={226} y={140} r={16} tone="red" />
      {/* glossy 3D "6+": extruded side, gold face, highlight */}
      <g fontFamily="'Arial Black', Roboto, Arial, sans-serif" fontWeight="900" fontSize="104" letterSpacing="-6">
        {[9, 7, 5, 3].map((d) => (
          <text key={d} x={88 + d * 0.6} y={124 + d} fill={`url(#${p}-side)`}>6+</text>
        ))}
        <text x={88} y={124} fill={`url(#${p}-gold)`} stroke="#fff1b8" strokeWidth="1.2">6+</text>
        <text x={88} y={124} fill="none" stroke="rgba(120,40,0,.45)" strokeWidth=".8">6+</text>
      </g>
      <ellipse cx={122} cy={56} rx={22} ry={5} fill="#fff" opacity=".35" transform="rotate(-12 122 56)" />
      <Chip p={p} x={112} y={142} r={13} tone="gold" />
      <Chip p={p} x={234} y={28} r={12} tone="red" />
      <Chip p={p} x={78} y={30} r={9} tone="gold" />
    </svg>
  );
}
