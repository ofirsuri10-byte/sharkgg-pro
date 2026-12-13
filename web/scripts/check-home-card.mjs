#!/usr/bin/env node
/**
 * Visual layout check for the ClubGG home screen club card (Club tab carousel).
 *
 *   npm run build && npm run check:home              (from web/)
 *   npm run check:home -- --shots ../shots --label after   also save screenshots
 *
 * Serves web/dist with `vite preview`, opens the home screen in Chromium and
 * WebKit at 390x844 and 390x664 and fails when:
 *   - the card parts are missing (artwork, share, role badge, name, ID, pills),
 *   - the players-now / tables pills are wider than their content needs, or do not
 *     sit side by side inside the card,
 *   - anything in the card (or the page) spills past its box or the screen,
 *   - the active card is not centered, or no neighbour card peeks in,
 *   - the page dots are not small dots + blue pill + a small outlined "+",
 *   - the page itself scrolls (fixed viewport lock).
 *
 * The /api answers below exist only inside this check's browser, so the
 * screen renders without a server. The app itself still uses the real API.
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let playwright;
try {
  playwright = await import('playwright');
} catch {
  console.error('check-home-card: Playwright is not installed (npm install in web/).');
  process.exit(2);
}

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const shotsAt = argv.indexOf('--shots');
const shotsDir = shotsAt >= 0 ? resolve(process.cwd(), argv[shotsAt + 1]) : null;
const label = argv.includes('--label') ? argv[argv.indexOf('--label') + 1] : '';
const PORT = 4181;
const BASE = `http://127.0.0.1:${PORT}`;

// Two clubs, so the active card has a neighbour; the second has a long name and big counts.
// Players-now = sum of seatedCount over the club's tables; tables = tableCount.
const fixtures = {
  '/api/clubs/mine': [
    { clubId: 'club_a', displayId: '249940', name: 'Shark club', role: 'OWNER', memberCount: 1, tableCount: 2, logoUri: null },
    { clubId: 'club_b', displayId: '518302', name: 'Friday Night Long Club Name', role: 'PLAYER', memberCount: 1284, tableCount: 128, logoUri: null },
  ],
  '/api/clubs/club_a/tables': [{ id: 't1', seatedCount: 3, maxSeats: 9 }, { id: 't2', seatedCount: 4, maxSeats: 6 }],
  '/api/clubs/club_b/tables': [{ id: 't3', seatedCount: 1234, maxSeats: 9 }],
};
const EXPECT = { players: '7', tables: '2' };

function startPreview() {
  const child = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
    cwd: webDir, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error('vite preview did not start (run npm run build first)')), 20000);
    const onData = (buf) => {
      if (String(buf).includes(String(PORT))) { clearTimeout(timer); ok(child); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); fail(new Error(`vite preview exited (${code})`)); });
  });
}

async function measure(page) {
  return page.evaluate(() => {
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const contentWidth = (el) => {
      const kids = [...el.children].map((k) => k.getBoundingClientRect()).filter((k) => k.width > 0);
      if (!kids.length) return 0;
      return Math.max(...kids.map((k) => k.right)) - Math.min(...kids.map((k) => k.left));
    };
    const card = document.querySelector('.hub-carousel .club-slide-wrap');
    const q = (sel) => (card ? card.querySelector(sel) : null);
    const pills = card ? [...card.querySelectorAll('.club-pill')] : [];
    const slides = [...document.querySelectorAll('.hub-carousel > .hub-slide')].map(rect);
    // Text that is cut off by its own box (other than an intended ellipsis on the name).
    const clipped = card
      ? [...card.querySelectorAll('*')].filter((el) => {
          if (el.closest('svg') || el.matches('.club-name')) return false;
          return el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflow !== 'visible';
        }).map((el) => el.className || el.tagName.toLowerCase())
      : [];
    const cardBox = rect(card);
    const outside = card
      ? [...card.querySelectorAll('*')].filter((el) => {
          if (el.closest('svg')) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && (r.left < cardBox.left - 0.5 || r.right > cardBox.right + 0.5 || r.bottom > cardBox.bottom + 0.5);
        }).map((el) => el.getAttribute('class') || el.tagName.toLowerCase())
      : [];
    const dots = [...document.querySelectorAll('.hub-dots > i')].map(rect);
    const activeDot = rect(document.querySelector('.hub-dots > i.on'));
    const plus = document.querySelector('.hub-dots .hub-plus');
    const plusRing = plus ? (plus.querySelector('span') || plus) : null;
    const plusStyle = plusRing ? getComputedStyle(plusRing) : null;
    return {
      innerWidth, innerHeight,
      scrollHeight: document.documentElement.scrollHeight,
      scrollWidth: document.documentElement.scrollWidth,
      card: cardBox,
      art: rect(q('.club-art')), artImg: rect(q('.club-art img, .club-art svg.club-art-logo, .club-art .club-art-logo')),
      share: rect(q('.club-share')), badge: rect(q('.club-role')), name: rect(q('.club-name')), id: rect(q('.club-id')),
      idText: q('.club-id')?.textContent ?? '',
      meta: !!q('.club-meta'),
      pills: pills.map((p) => ({ ...rect(p), content: contentWidth(p), text: p.textContent, kind: p.hasAttribute('data-players') ? 'players' : p.hasAttribute('data-tables') ? 'tables' : '' })),
      chipIcon: !!(card && card.querySelector('.cgx-chip, [data-chips]')),
      slides, dots, activeDot, plus: rect(plusRing), plusBg: plusStyle?.backgroundColor ?? '', plusBorder: plusStyle?.borderTopWidth ?? '',
      clipped, outside,
      font: card ? getComputedStyle(q('.club-name') || card).fontFamily : '',
    };
  });
}

function problems(m) {
  const out = [];
  if (!m.card) return ['club card (.hub-carousel .club-slide-wrap) not found'];
  for (const k of ['art', 'share', 'badge', 'name', 'id']) if (!m[k]) out.push(`card part missing: ${k}`);
  if (out.length) return out;
  if (m.meta) out.push('old "Owner · players · tables" text line still shown');
  if (m.idText.trim() !== '(ID : 249940)') out.push(`ID line is "${m.idText}", expected "(ID : 249940)"`);
  // Artwork fills the top of the card, the share button sits in its top-right corner.
  if (m.art.width < m.card.width - 30) out.push(`artwork is ${m.art.width.toFixed(0)}px wide in a ${m.card.width.toFixed(0)}px card (should fill it)`);
  if (m.art.height < m.art.width * 0.7) out.push(`artwork ${m.art.width.toFixed(0)}x${m.art.height.toFixed(0)} is far from square`);
  if (!m.artImg || m.artImg.width < m.art.width - 1 || m.artImg.height < m.art.height - 1) out.push('club logo does not fill the artwork');
  if (m.share.right < m.art.right - 20 || m.share.top > m.art.top + 20) out.push('share button is not in the artwork top-right corner');
  if (m.name.top < m.art.bottom || m.id.top < m.name.bottom - 1) out.push('name / ID are not below the artwork in order');
  if (m.badge.right > m.name.left + 1 || Math.abs((m.badge.top + m.badge.bottom) / 2 - (m.name.top + m.name.bottom) / 2) > 3) out.push('role badge is not just left of the name, vertically centered');
  // Badge + name group is centered in the card.
  const groupMid = (m.badge.left + m.name.right) / 2;
  const cardMid = (m.card.left + m.card.right) / 2;
  if (Math.abs(groupMid - cardMid) > 3) out.push(`badge+name is off-center by ${(groupMid - cardMid).toFixed(1)}px`);
  // Two pills side by side, under the ID, sized to content (+ padding), not stretched bars.
  if (m.chipIcon) out.push('chip icon / chip balance still on the card (ClubGG: players + tables)');
  if (m.pills.length !== 2) out.push(`expected 2 pills (players now, tables), found ${m.pills.length}`);
  else {
    const [a, b] = m.pills;
    if (a.kind !== 'players' || b.kind !== 'tables') out.push('pill order should be players (left), tables (right)');
    if (a.text.trim() !== EXPECT.players) out.push(`players pill shows "${a.text}", expected ${EXPECT.players} (sum of seated players)`);
    if (b.text.trim() !== EXPECT.tables) out.push(`tables pill shows "${b.text}", expected ${EXPECT.tables}`);
    if (Math.abs(a.top - b.top) > 1 || a.right > b.left) out.push('pills are not side by side');
    if (a.top < m.id.bottom) out.push('pills overlap the ID line');
    for (const p of m.pills) {
      if (p.width - p.content > 30) out.push(`pill "${p.text}" is ${p.width.toFixed(0)}px for ${p.content.toFixed(0)}px of content (should hug its content)`);
      if (p.height > 30) out.push(`pill "${p.text}" is ${p.height.toFixed(0)}px tall (compact pill expected)`);
    }
    const mid = (a.left + b.right) / 2;
    if (Math.abs(mid - cardMid) > 3) out.push(`pill row is off-center by ${(mid - cardMid).toFixed(1)}px`);
  }
  if (m.clipped.length) out.push(`text cut off inside: ${[...new Set(m.clipped)].join(', ')}`);
  if (m.outside.length) out.push(`card parts outside the card: ${[...new Set(m.outside)].join(', ')}`);
  // Carousel: active card centered, a neighbour peeks in from the right.
  const cardCenter = (m.card.left + m.card.right) / 2;
  if (Math.abs(cardCenter - m.innerWidth / 2) > 2) out.push(`active card is off-center by ${(cardCenter - m.innerWidth / 2).toFixed(1)}px`);
  const next = m.slides[1];
  if (!next || next.left >= m.innerWidth - 8) out.push('no neighbour card peeks in on the right');
  // Dots: small grey dots, the active one an elongated pill, a small outlined "+" last.
  if (!m.activeDot) out.push('no active page dot');
  else if (m.activeDot.width < m.activeDot.height * 1.8) out.push('active page dot is not an elongated pill');
  const small = m.dots.filter((d) => d !== null && d.width < 9);
  if (small.length && small.some((d) => d.height > 8)) out.push('page dots are too big');
  if (!m.plus) out.push('"+" page indicator missing');
  else {
    if (m.plus.width > 10 || m.plus.height > 10) out.push(`"+" indicator is ${m.plus.width.toFixed(0)}px (should be dot sized)`);
    if (m.plusBorder === '0px') out.push('"+" indicator is not outlined');
    if (!/rgba\(0, 0, 0, 0\)|transparent/.test(m.plusBg)) out.push(`"+" indicator is filled (${m.plusBg}), should be outlined`);
  }
  if (m.scrollWidth > m.innerWidth) out.push(`page is ${m.scrollWidth}px wide (> ${m.innerWidth})`);
  if (m.scrollHeight > m.innerHeight) out.push(`page scrolls: scrollHeight ${m.scrollHeight} > ${m.innerHeight}`);
  if (!/roboto/i.test(m.font.split(',')[0])) out.push(`card font is "${m.font}", expected Roboto first`);
  return out;
}

const preview = await startPreview();
let failed = 0;
try {
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });
  for (const engine of ['chromium', 'webkit']) {
    const browser = await playwright[engine].launch();
    for (const height of [844, 664]) {
      const ctx = await browser.newContext({ viewport: { width: 390, height }, deviceScaleFactor: 2, isMobile: engine === 'chromium', hasTouch: true });
      await ctx.addInitScript(() => {
        localStorage.setItem('sharkgg.token', 'check-token');
        localStorage.setItem('sharkgg.user', JSON.stringify({ id: 'u1', email: 'check@example.invalid', nickname: 'Owner', role: 'USER', avatarUri: null }));
      });
      await ctx.route(/\/(api|socket\.io)\//, (route) => {
        const path = new URL(route.request().url()).pathname;
        const body = path in fixtures ? fixtures[path] : [];
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });
      const page = await ctx.newPage();
      await page.goto(BASE + '/');
      await page.waitForSelector('.hub-carousel .club-slide-wrap');
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(150);
      const m = await measure(page);
      const bad = problems(m);
      if (shotsDir) {
        const name = `${label ? label + '-' : ''}${engine}-390x${height}`;
        await page.screenshot({ path: `${shotsDir}/${name}.png` });
      }
      const tag = `${engine} 390x${height}`;
      const pillInfo = m.pills?.map((p) => `${p.width.toFixed(0)}/${p.content.toFixed(0)}px`).join(' ') || '-';
      console.log(`${bad.length ? 'FAIL' : 'ok  '} ${tag}  card ${m.card ? m.card.width.toFixed(0) + 'x' + m.card.height.toFixed(0) : '-'}, pills (width/content) ${pillInfo}`);
      for (const p of bad) console.log(`       - ${p}`);
      failed += bad.length ? 1 : 0;
      await ctx.close();
    }
    await browser.close();
  }
} finally {
  preview.kill();
}
if (failed) {
  console.error(`\ncheck-home-card: ${failed} layout(s) failed`);
  process.exit(1);
}
console.log('\ncheck-home-card: all layouts ok');
