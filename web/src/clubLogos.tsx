import { useId } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

/** Seven glossy ClubGG-style preset club emblems + localStorage persistence. */

export interface Preset {
  name: string;
  kind: 'club' | 'diamond' | 'heart' | 'spade' | 'J' | 'Q' | 'K';
  bg: [string, string];
  glow: string;
  g: [string, string];
}

export const PRESETS: Preset[] = [
  { name: 'Emerald Club', kind: 'club', bg: ['#0b3d24', '#03140b'], glow: '#00e676', g: ['#b9ffd6', '#12b866'] },
  { name: 'Navy Diamond', kind: 'diamond', bg: ['#0f2a66', '#050d24'], glow: '#3d8bff', g: ['#c6e0ff', '#2f7cf0'] },
  { name: 'Crimson Heart', kind: 'heart', bg: ['#5a0f1e', '#1d0409'], glow: '#ff3b57', g: ['#ffc2cb', '#e0203c'] },
  { name: 'Obsidian Spade', kind: 'spade', bg: ['#2b2f33', '#08090a'], glow: '#c9d3dc', g: ['#ffffff', '#9aa6b1'] },
  { name: 'Rose-Gold J', kind: 'J', bg: ['#3d1670', '#12061f'], glow: '#d99a86', g: ['#ffe3d6', '#d08a73'] },
  { name: 'Teal Q', kind: 'Q', bg: ['#0c4a4f', '#031518'], glow: '#6fe3ea', g: ['#f2ffff', '#9bb8bd'] },
  { name: 'Bronze K', kind: 'K', bg: ['#5e3a12', '#1b0f03'], glow: '#ffbf3c', g: ['#fff0b0', '#d9a021'] },
];

const KEY = (clubId: string) => 'sharkgg.clublogo.' + clubId;

/** 'p:<index>' for a preset, or a data: URL for an uploaded image. */
export function getClubLogo(clubId: string | null | undefined): string | null {
  if (!clubId) return null;
  try {
    return localStorage.getItem(KEY(clubId));
  } catch {
    return null;
  }
}

export function setClubLogo(clubId: string, value: string): void {
  try {
    localStorage.setItem(KEY(clubId), value);
  } catch {
    /* storage full / blocked: the logo just falls back to the default */
  }
}

function Glyph({ kind }: { kind: Preset['kind'] }) {
  switch (kind) {
    case 'club':
      return (
        <g>
          <circle cx="50" cy="29" r="17" />
          <circle cx="29" cy="58" r="17" />
          <circle cx="71" cy="58" r="17" />
          <circle cx="50" cy="52" r="13" />
          <path d="M50 52C50 72 46 84 36 92H64C54 84 50 72 50 52Z" />
        </g>
      );
    case 'diamond':
      return <path d="M50 6L86 50L50 94L14 50Z" strokeLinejoin="round" />;
    case 'heart':
      return <path d="M50 90C16 66 8 47 8 33C8 19 19 10 31 10C40 10 47 15 50 23C53 15 60 10 69 10C81 10 92 19 92 33C92 47 84 66 50 90Z" />;
    case 'spade':
      return (
        <g>
          <path d="M50 6C50 6 10 38 10 61C10 76 24 83 36 77C41 75 45 72 47 68C46 79 43 87 36 94H64C57 87 54 79 53 68C55 72 59 75 64 77C76 83 90 76 90 61C90 38 50 6 50 6Z" />
        </g>
      );
    default:
      return (
        <g>
          <path d="M27 30L33 14L42 24L50 9L58 24L67 14L73 30Z" />
          <rect x="27" y="31" width="46" height="5" rx="2" />
          <text x="50" y="92" textAnchor="middle" fontFamily="Roboto, 'Roboto Condensed', Arial, sans-serif" fontWeight="700" fontSize="62">
            {kind}
          </text>
        </g>
      );
  }
}

export function PresetEmblem({ index, className }: { index: number; className?: string }) {
  const p = PRESETS[((index % PRESETS.length) + PRESETS.length) % PRESETS.length]!;
  const uid = useId().replace(/:/g, '');
  const letter = p.kind.length === 1;
  const t = letter ? 'translate(21 8) scale(0.58)' : 'translate(20 9) scale(0.6)';
  const rt = letter ? 'translate(21 114.8) scale(0.58 -0.58)' : 'translate(20 121.8) scale(0.6 -0.6)';
  return (
    <svg className={className} viewBox="0 0 100 100" aria-hidden role="img">
      <defs>
        <linearGradient id={uid + 'bg'} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={p.bg[0]} />
          <stop offset="1" stopColor={p.bg[1]} />
        </linearGradient>
        <radialGradient id={uid + 'gl'} cx="50%" cy="46%" r="52%">
          <stop offset="0" stopColor={p.glow} stopOpacity="0.62" />
          <stop offset="0.55" stopColor={p.glow} stopOpacity="0.16" />
          <stop offset="1" stopColor={p.glow} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={uid + 'g'} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={p.g[0]} />
          <stop offset="1" stopColor={p.g[1]} />
        </linearGradient>
        <linearGradient id={uid + 'bv'} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.42" />
          <stop offset="0.35" stopColor="#fff" stopOpacity="0.06" />
          <stop offset="1" stopColor="#000" stopOpacity="0.45" />
        </linearGradient>
        <linearGradient id={uid + 'fl'} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.55" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <mask id={uid + 'm'}>
          <rect x="0" y="62" width="100" height="38" fill={'url(#' + uid + 'fl)'} />
        </mask>
        <filter id={uid + 'b'} x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation="3.2" />
        </filter>
        <clipPath id={uid + 'c'}>
          <rect x="1" y="1" width="98" height="98" rx="17" />
        </clipPath>
      </defs>
      <rect x="1" y="1" width="98" height="98" rx="17" fill={'url(#' + uid + 'bg)'} />
      <g clipPath={'url(#' + uid + 'c)'}>
        <rect width="100" height="100" fill={'url(#' + uid + 'gl)'} />
        <ellipse cx="50" cy="88" rx="34" ry="6" fill={p.glow} opacity="0.35" filter={'url(#' + uid + 'b)'} />
        <g mask={'url(#' + uid + 'm)'} opacity="0.4">
          <g transform={rt} fill={'url(#' + uid + 'g)'} stroke="none">
            <Glyph kind={p.kind} />
          </g>
        </g>
        <g transform={t} fill={p.glow} opacity="0.7" filter={'url(#' + uid + 'b)'}>
          <Glyph kind={p.kind} />
        </g>
        <g transform={t} fill={'url(#' + uid + 'g)'} stroke="rgba(255,255,255,.55)" strokeWidth="1">
          <Glyph kind={p.kind} />
        </g>
        <ellipse cx="50" cy="-8" rx="62" ry="30" fill="#fff" opacity="0.09" />
      </g>
      <rect x="1.5" y="1.5" width="97" height="97" rx="16.5" fill="none" stroke={'url(#' + uid + 'bv)'} strokeWidth="2" />
    </svg>
  );
}

/** Renders whatever logo value is stored (preset or uploaded image). */
export function ClubLogoView({ value, className }: { value: string | null | undefined; className?: string }) {
  if (value && value.startsWith('data:')) {
    return <img className={className} src={value} alt="" draggable={false} />;
  }
  const idx = value && value.startsWith('p:') ? Number(value.slice(2)) || 0 : 0;
  return <PresetEmblem index={idx} className={className} />;
}

/** Center-crop + downscale an image file to a square data URL (and Blob). */
export async function squareImage(file: File, size = 320): Promise<{ dataUrl: string; blob: Blob }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read that image'));
      el.src = url;
    });
    const s = Math.min(img.width, img.height);
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');
    ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode failed'))), 'image/jpeg', 0.86),
    );
    return { dataUrl, blob };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Render a preset emblem to a square PNG so it can be stored on the server (shared across devices). */
export async function presetPng(index: number, size = 320): Promise<Blob> {
  const host = document.createElement('div');
  const root = createRoot(host);
  flushSync(() => root.render(<PresetEmblem index={index} />));
  const svg = host.querySelector('svg');
  if (!svg) {
    root.unmount();
    throw new Error('Could not draw the logo');
  }
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  const markup = new XMLSerializer().serializeToString(svg);
  root.unmount();
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup);
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Could not draw the logo'));
    el.src = url;
  });
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.drawImage(img, 0, 0, size, size);
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not draw the logo'))), 'image/png'),
  );
}

/** Blob to upload for a stored logo value ('p:<i>' preset or data: URL). */
export async function logoBlob(value: string, file: Blob | null): Promise<Blob> {
  if (file) return file;
  if (value.startsWith('p:')) return presetPng(Number(value.slice(2)) || 0);
  const res = await fetch(value);
  return res.blob();
}
