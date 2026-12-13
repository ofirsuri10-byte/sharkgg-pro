#!/usr/bin/env node
/**
 * Visual layout check for the ClubGG club lobby header.
 *
 *   npm run build && npm run check:lobby            (from web/)
 *   npm run check:lobby -- --shots ../shots         also save screenshots
 *
 * Serves web/dist with `vite preview`, opens the lobby in Chromium and WebKit
 * (iPhone Safari's engine) at 390x844 and 390x664, and fails when:
 *   - the club chip balance pill is wider than its content (ClubGG: compact pill),
 *   - the "Free Level" badge or its hexagon leaves the screen,
 *   - anything in the header spills past the screen edge,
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
  console.error('check-lobby-header: Playwright is not installed (npm install in web/).');
  process.exit(2);
}

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const shotsAt = argv.indexOf('--shots');
const shotsDir = shotsAt >= 0 ? resolve(process.cwd(), argv[shotsAt + 1]) : null;
const label = argv.includes('--label') ? argv[argv.indexOf('--label') + 1] : '';
const PORT = 4179;
const BASE = `http://127.0.0.1:${PORT}`;

const CLUB = 'club_check';
const fixtures = {
  '/api/clubs/mine': [{ clubId: CLUB, displayId: '249940', name: 'Shark club', role: 'OWNER', memberCount: 1, tableCount: 1, logoUri: null }],
  [`/api/clubs/${CLUB}/me`]: {
    clubId: CLUB, displayId: '249940', name: 'Shark club', memberCount: 1, tableCount: 1, isMember: true, role: 'OWNER',
    chipsCents: 0, chips: 0, badBeatJackpotCents: 0, badBeatJackpot: 0, level: 1, maxMembers: 50, logoUri: null,
    notice: '', creditVisible: false, creditUnlimited: false, creditCents: null, autoAcceptMembers: false,
  },
  [`/api/clubs/${CLUB}/tables`]: [],
  '/api/clubs/levels': [{ level: 1, name: 'Free', maxMembers: 50, monthlyPriceCents: 0, price: 0 }],
};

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
    const box = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width };
    };
    const bal = document.querySelector('.lb-bal');
    // Width the pill's children actually need: first child left edge to last child right edge.
    let contentWidth = 0;
    if (bal && bal.children.length) {
      const kids = [...bal.children].map((k) => k.getBoundingClientRect());
      contentWidth = Math.max(...kids.map((k) => k.right)) - Math.min(...kids.map((k) => k.left));
    }
    const offenders = [...document.querySelectorAll('.lb-info *')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.left < -0.5 || r.right > innerWidth + 0.5);
      })
      .map((el) => el.getAttribute('class') || el.tagName.toLowerCase());
    return {
      innerWidth, innerHeight,
      scrollHeight: document.documentElement.scrollHeight,
      scrollWidth: document.documentElement.scrollWidth,
      bal: box('.lb-bal'), balContent: contentWidth,
      level: box('.lb-level'), hex: box('.lb-hex'),
      font: bal ? getComputedStyle(bal).fontFamily : '',
      offenders,
    };
  });
}

function problems(m) {
  const out = [];
  if (!m.bal) return ['.lb-bal (chip balance pill) not found'];
  if (!m.level || !m.hex) return ['.lb-level / .lb-hex (Free Level badge) not found'];
  // Pill = content + its own side padding (about 17px). Allow a little slack, never a stretched bar.
  const slack = m.bal.width - m.balContent;
  if (slack > 28) out.push(`chip pill is ${m.bal.width.toFixed(0)}px wide for ${m.balContent.toFixed(0)}px of content (should hug its content)`);
  // The badge and its hexagon must sit inside the header's 16px side margin (like the logo above them).
  // "Just on screen" is not enough: iPhone's wider system font (before Roboto loads) pushed it off.
  if (m.level.left < 15.5) out.push(`Free Level badge starts at ${m.level.left.toFixed(1)}px (must be >= 16px, the header margin)`);
  if (m.hex.left < 15.5) out.push(`level hexagon starts at ${m.hex.left.toFixed(1)}px (must be >= 16px, the header margin)`);
  if (m.offenders.length) out.push(`header parts outside the screen: ${[...new Set(m.offenders)].join(', ')}`);
  if (m.scrollWidth > m.innerWidth) out.push(`page is ${m.scrollWidth}px wide (> ${m.innerWidth})`);
  if (m.scrollHeight > m.innerHeight) out.push(`page scrolls: scrollHeight ${m.scrollHeight} > ${m.innerHeight}`);
  if (!/roboto/i.test(m.font.split(',')[0])) out.push(`pill font is "${m.font}", expected Roboto first`);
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
      await page.getByText('Shark club').first().click();
      await page.waitForSelector('.lb-bal');
      await page.evaluate(() => document.fonts.ready);
      const m = await measure(page);
      const bad = problems(m);
      if (shotsDir) {
        const name = `${label ? label + '-' : ''}${engine}-390x${height}`;
        await page.screenshot({ path: `${shotsDir}/${name}.png` });
        await page.locator('.lb-info').screenshot({ path: `${shotsDir}/${name}-header.png` });
      }
      // Same screen with iPhone's system font (what shows before Roboto loads): the badge must still fit.
      await page.addStyleTag({ content: '.lb-level, .lb-bal { font-family: -apple-system, system-ui, sans-serif !important; }' });
      const sys = await measure(page);
      for (const p of problems({ ...sys, font: 'Roboto' })) bad.push(`with system font: ${p}`);
      const tag = `${engine} 390x${height}`;
      console.log(`${bad.length ? 'FAIL' : 'ok  '} ${tag}  pill ${m.bal.width.toFixed(0)}px (content ${m.balContent.toFixed(0)}px), level badge left ${m.level.left.toFixed(1)}px, hexagon left ${m.hex.left.toFixed(1)}px`);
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
  console.error(`\ncheck-lobby-header: ${failed} layout(s) failed`);
  process.exit(1);
}
console.log('\ncheck-lobby-header: all layouts ok');
