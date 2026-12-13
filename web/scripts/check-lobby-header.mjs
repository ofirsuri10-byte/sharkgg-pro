#!/usr/bin/env node
/**
 * Visual layout check for the ClubGG club lobby header.
 *
 *   npm run build && npm run check:lobby            (from web/)
 *   npm run check:lobby -- --shots ../shots         also save screenshots
 *
 * Serves web/dist with `vite preview`, opens the lobby in Chromium and WebKit
 * (iPhone Safari's engine) at 390x844 and 390x664, and fails when:
 *   - the blue C credit pill and the red chip pill are not two equal-width pills
 *     side by side in one row (ClubGG layout),
 *   - a pill value is not right-aligned, or is cut off ("...") inside its pill,
 *   - an "Unlimited" credit pill still sits on the Notice row,
 *   - the "Free Level" badge or its hexagon leaves the logo column / the screen,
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
    chipsCents: 98495000, chips: 984950, badBeatJackpotCents: 0, badBeatJackpot: 0, level: 1, maxMembers: 50, logoUri: null,
    notice: '', creditVisible: true, creditUnlimited: true, creditCents: null, autoAcceptMembers: false,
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
    const pill = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const v = el.querySelector('.num');
      const vr = v.getBoundingClientRect();
      // Where the text itself ends (a Range covers the glyphs, not the stretched span).
      const range = document.createRange();
      range.selectNodeContents(v);
      const tr = range.getBoundingClientRect();
      return {
        left: r.left, right: r.right, top: r.top, width: r.width,
        textRight: tr.right, padRight: parseFloat(getComputedStyle(el).paddingRight),
        clipped: v.scrollWidth > v.clientWidth + 0.5 || vr.right > r.right + 0.5,
        text: v.textContent,
      };
    };
    const noticeCredit = document.querySelector('.lb-notice-row [data-credit], .lb-notice-row .lb-credit');
    const logoCol = box('.lb-logo-col');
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
      credit: pill('.lb-credit'), bal: pill('.lb-bal'), logoCol,
      noticeCredit: !!noticeCredit || /Unlimited/.test(document.querySelector('.lb-notice-row')?.textContent || ''),
      level: box('.lb-level'), hex: box('.lb-hex'),
      font: document.querySelector('.lb-bal') ? getComputedStyle(document.querySelector('.lb-bal')).fontFamily : '',
      offenders,
    };
  });
}

function problems(m) {
  const out = [];
  if (!m.bal) return ['.lb-bal (red chip pill) not found'];
  if (!m.credit) return ['.lb-credit (blue C Unlimited pill) not found in the club info block'];
  if (!m.level || !m.hex) return ['.lb-level / .lb-hex (Free Level badge) not found'];
  if (m.noticeCredit) out.push('an Unlimited / credit pill is still on the Notice row (ClubGG has none there)');
  if (Math.abs(m.credit.top - m.bal.top) > 0.5) out.push(`pills are not in one row (tops ${m.credit.top.toFixed(1)} vs ${m.bal.top.toFixed(1)})`);
  if (!(m.credit.right <= m.bal.left)) out.push('Unlimited pill must be left of the chip pill');
  if (Math.abs(m.credit.width - m.bal.width) > 1) out.push(`pills differ in width: ${m.credit.width.toFixed(1)} vs ${m.bal.width.toFixed(1)}`);
  if (m.bal.right < m.innerWidth - 16.5) out.push(`pill row ends at ${m.bal.right.toFixed(1)}px, should fill to the 16px margin (${m.innerWidth - 16})`);
  for (const [name, p] of [['Unlimited', m.credit], ['chip', m.bal]]) {
    if (p.clipped) out.push(`${name} pill value "${p.text}" is cut off`);
    const gap = p.right - p.padRight - p.textRight;
    if (Math.abs(gap) > 1.5) out.push(`${name} pill value is not right-aligned (${gap.toFixed(1)}px from the right padding)`);
  }
  // The badge and its hexagon must sit inside the header's 16px side margin (like the logo above them).
  // "Just on screen" is not enough: iPhone's wider system font (before Roboto loads) pushed it off.
  if (m.level.left < 15.5) out.push(`Free Level badge starts at ${m.level.left.toFixed(1)}px (must be >= 16px, the header margin)`);
  if (m.hex.left < 15.5) out.push(`level hexagon starts at ${m.hex.left.toFixed(1)}px (must be >= 16px, the header margin)`);
  if (m.logoCol && m.level.right > m.logoCol.right + 0.5) out.push(`Free Level badge (right ${m.level.right.toFixed(1)}) is wider than the logo column (${m.logoCol.right.toFixed(1)})`);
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
      await page.addStyleTag({ content: '.lb-level, .lb-pill { font-family: -apple-system, system-ui, sans-serif !important; }' });
      const sys = await measure(page);
      for (const p of problems({ ...sys, font: 'Roboto' })) bad.push(`with system font: ${p}`);
      const tag = `${engine} 390x${height}`;
      console.log(`${bad.length ? 'FAIL' : 'ok  '} ${tag}  pills ${m.credit?.width.toFixed(0)}px + ${m.bal.width.toFixed(0)}px ("${m.credit?.text}" / "${m.bal.text}"), level badge left ${m.level.left.toFixed(1)}px, hexagon left ${m.hex.left.toFixed(1)}px`);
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
