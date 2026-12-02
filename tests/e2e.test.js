/*
 * End-to-end self-test for the on-demand reader against a running Flask server.
 * Requires: Playwright + Chromium (see tests/bench-lazy.test.js for the
 * 100k-char benchmark with measurement-range / node-peak assertions).
 *
 * Run:
 *   python -m flask --app app.server run --host 127.0.0.1 --port 8000
 *   BASE_URL=http://127.0.0.1:8000 node tests/e2e.test.js
 *
 * The Playwright module is loaded from /tmp/pw when present (the image's
 * convention), otherwise from the ambient node_modules.
 */
'use strict';

let chromium;
try {
  ({ chromium } = require('/tmp/pw/node_modules/playwright'));
} catch (e) {
  ({ chromium } = require('playwright'));
}

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8000';
let passed = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) {
    passed++;
    console.log('  ok - ' + name);
  } else {
    failures.push(name + (extra ? ' :: ' + extra : ''));
    console.log('  FAIL - ' + name + (extra ? ' :: ' + extra : ''));
  }
}

// Visible text of #page with printed-page marker tags removed.
function stripPage(root) {
  const clone = root.cloneNode(true);
  clone.querySelectorAll('.pbreak').forEach((n) => n.remove());
  return clone.textContent;
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => failures.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') failures.push('console: ' + m.text()); });

  await page.goto(BASE + '/', { waitUntil: 'networkidle' });

  const sample = await (await fetch(BASE + '/api/sample')).text();
  await page.evaluate((t) => window.__reader.loadText(t), sample);
  await page.waitForTimeout(120);

  /* ---------- 1. lazy first screen: one committed screen, position shown ---------- */
  const initial = await page.evaluate(() => {
    const r = window.__reader;
    const s = r.state;
    return {
      ledger: s.pages.length,
      idx: s.index,
      start: s.pages[0].start,
      end: s.pages[0].end,
      ribbonCh: r.ribbonCharNodes(),
      peak: r.stats.peakNodes,
      pos: document.getElementById('pos').textContent,
      stats: document.getElementById('measureStats').textContent,
      overflow: document.getElementById('page').scrollHeight - document.getElementById('page').clientHeight
    };
  });
  ok('first load commits exactly the first lazy screen', initial.ledger === 1, JSON.stringify(initial));
  ok('first screen starts at offset 0', initial.start === 0);
  ok('position indicator shows current position while total is unknown', /当前屏/.test(initial.pos), initial.pos);
  ok('measurement ribbon is released after open (0 char nodes at rest)', initial.ribbonCh === 0);
  ok('measurement peak stays under the 4000 cap', initial.peak <= 4000, String(initial.peak));
  ok('first sample screen fits the reading box', initial.overflow <= 2, String(initial.overflow));
  ok('on-page measurement stats line is rendered', /按需测量/.test(initial.stats), initial.stats);

  /* ---------- 2. real buttons: next / prev exact round trip ---------- */
  const sig0 = await page.evaluate(() => JSON.stringify({ i: window.__reader.state.index, p: window.__reader.state.pages[0] }));
  const text0 = await page.evaluate(stripPage, await page.$('#page'));
  await page.click('#btnNext');
  await page.waitForTimeout(60);
  const movedIdx = await page.evaluate(() => window.__reader.state.index);
  const sig1 = await page.evaluate(() => JSON.stringify({ i: window.__reader.state.index, p: window.__reader.state.pages[window.__reader.state.index] }));
  await page.click('#btnPrev');
  await page.waitForTimeout(60);
  const sig2 = await page.evaluate(() => JSON.stringify({ i: window.__reader.state.index, p: window.__reader.state.pages[0] }));
  const text2 = await page.evaluate(stripPage, await page.$('#page'));
  ok('Next button moves to the second ledger screen', movedIdx === 1, String(movedIdx));
  ok('Prev button restores the exact first screen signature', sig0 === sig2, JSON.stringify({ sig0, sig2 }));
  ok('restored screen shows identical text', text0 === text2);
  ok('the second screen actually differs from the first', sig0 !== sig1);

  /* ---------- 3. full lazy walk: every slice exact, tiling, coverage, fit ---------- */
  const walk = await page.evaluate((t) => {
    const r = window.__reader; const C = r.core;
    r.loadText(t);
    const parsed = r.state.parsed;
    const full = C.codePoints(parsed.paras.filter((p) => !p.blank).map((p) => p.text).join('')).join('');
    const rows = [];
    const seenMarkers = new Set();
    let concat = '';
    let maxOY = 0;
    for (let g = 0; g < 500; g++) {
      const s = r.state;
      const pg = s.pages[s.index];
      const root = document.getElementById('page');
      const clone = root.cloneNode(true);
      clone.querySelectorAll('.pbreak').forEach((n) => {
        const m = n.textContent.match(/第\s*(\d+)\s*页/);
        if (m) seenMarkers.add(Number(m[1]));
        n.remove();
      });
      const shown = clone.textContent;
      const expected = C.codePoints(full).slice(pg.start, pg.end).join('');
      maxOY = Math.max(maxOY, root.scrollHeight - root.clientHeight);
      rows.push({ i: s.index, start: pg.start, end: pg.end, match: shown === expected });
      concat += shown;
      if (pg.end >= parsed.length) break;
      r.go(1);
    }
    return {
      n: rows.length,
      concatEqual: concat === full,
      mismatches: rows.filter((x) => !x.match),
      tiling: rows.every((x, i) => i === 0 ? x.start === 0 : x.start === rows[i - 1].end),
      lastEnd: rows[rows.length - 1].end, total: parsed.length,
      seenMarkers: [...seenMarkers].sort((a, b) => a - b),
      maxOY
    };
  }, sample);
  ok('sample walk produced multiple screens', walk.n > 1, String(walk.n));
  ok('every sample screen renders exactly its offset slice', walk.mismatches.length === 0, JSON.stringify(walk.mismatches[0]));
  ok('sample concatenation equals the full text (不重不漏)', walk.concatEqual);
  ok('sample intervals tile 0..EOF', walk.tiling && walk.lastEnd === walk.total, JSON.stringify({ lastEnd: walk.lastEnd, total: walk.total }));
  ok('every sample screen fits vertically', walk.maxOY <= 2, String(walk.maxOY));
  ok('all 5 printed markers appear across screens', [1, 2, 3, 4, 5].every((n) => walk.seenMarkers.includes(n)), JSON.stringify(walk.seenMarkers));

  /* ---------- 4. jump by printed page via the real toolbar ---------- */
  await page.fill('#jumpInput', '3');
  await page.click('#btnJump');
  await page.waitForTimeout(120);
  const jump3 = await page.evaluate(() => {
    const s = window.__reader.state;
    const m = s.parsed.markers.find((x) => x.num === 3);
    const pg = s.pages[s.index];
    const full = s.parsed.paras.filter((p) => !p.blank).map((p) => p.text).join('');
    return { offset: m.offset, pageStart: pg.start, pageEnd: pg.end, anchor: s.anchor,
      firstChar: Array.from(full)[m.offset] };
  });
  const shown3 = (await page.evaluate(stripPage, await page.$('#page'))).trimStart();
  ok('jump to p3 opens a screen starting exactly at the p3 first char',
    jump3.pageStart === jump3.offset && jump3.anchor === jump3.offset, JSON.stringify(jump3));
  ok('p3 rendered text begins with the marker first character', shown3.startsWith(jump3.firstChar),
    `first=${jump3.firstChar} shown=${shown3.slice(0, 8)}`);
  const tags3 = await page.locator('.pbreak-tag').allTextContents();
  ok('p3 break marker tag is visible', tags3.some((t) => t.includes('3')), JSON.stringify(tags3));

  await page.fill('#jumpInput', '4');
  await page.click('#btnJump');
  await page.waitForTimeout(120);
  const flashNum = await page.evaluate(() => {
    const f = document.querySelector('.pbreak.flash');
    return f ? f.getAttribute('data-num') : null;
  });
  ok('jump highlights exactly the requested marker (p4)', flashNum === '4', String(flashNum));

  /* ---------- 5. missing / empty page numbers stay put ---------- */
  const before = await page.evaluate(() => JSON.stringify({ i: window.__reader.state.index, p: window.__reader.state.pages[0] }));
  await page.fill('#jumpInput', '99');
  await page.click('#btnJump');
  await page.waitForTimeout(300);
  const afterMissing = await page.evaluate(() => JSON.stringify({ i: window.__reader.state.index, p: window.__reader.state.pages[0] }));
  const toastText = await page.locator('#toast').textContent();
  ok('missing page 99 leaves the reader on the same screen', before === afterMissing);
  ok('toast explains the page was not found', /找不到/.test(toastText), toastText);

  await page.fill('#jumpInput', '');
  await page.click('#btnJump');
  await page.waitForTimeout(120);
  const afterEmpty = await page.evaluate(() => JSON.stringify({ i: window.__reader.state.index, p: window.__reader.state.pages[0] }));
  ok('empty page number also leaves the reader in place', afterEmpty === afterMissing);

  /* ---------- 6. round trip after a jump (pick p3: content remains ahead) ---------- */
  await page.fill('#jumpInput', '3');
  await page.click('#btnJump');
  await page.waitForTimeout(120);
  const nextEnabledAfterJump = await page.evaluate(() => !document.getElementById('btnNext').disabled);
  ok('Next is enabled on the p3 jump screen (more content ahead)', nextEnabledAfterJump);
  const jSig = await page.evaluate(() => JSON.stringify({ i: window.__reader.state.index, p: window.__reader.state.pages[0] }));
  const jText = await page.evaluate(stripPage, await page.$('#page'));
  await page.click('#btnNext');
  await page.waitForTimeout(60);
  await page.click('#btnPrev');
  await page.waitForTimeout(60);
  const jSigBack = await page.evaluate(() => JSON.stringify({ i: window.__reader.state.index, p: window.__reader.state.pages[0] }));
  const jTextBack = await page.evaluate(stripPage, await page.$('#page'));
  ok('round trip after jump restores the exact screen', jSig === jSigBack && jText === jTextBack);

  /* ---------- 7. reflow anchor invariants (font + resize) ---------- */
  await page.evaluate(() => window.__reader.jump(4));
  await page.waitForTimeout(100);
  const oldFirstFont = await page.evaluate(() => window.__reader.state.pages[0].start);
  await page.click('#btnFontPlus');
  await page.click('#btnFontPlus');
  await page.waitForTimeout(400);
  const fontInfo = await page.evaluate((oldFirst) => {
    const s = window.__reader.state;
    const pg = s.pages[s.index];
    return { oldFirst, start: pg.start, end: pg.end, anchor: s.anchor,
      onScreen: pg.start <= oldFirst && oldFirst < pg.end,
      lineStart: pg.start === pg.lines[0].start, anchorEq: s.anchor === pg.start,
      overflow: document.getElementById('page').scrollHeight - document.getElementById('page').clientHeight };
  }, oldFirstFont);
  ok('font growth keeps old first char on screen and starts at its line start',
    fontInfo.onScreen && fontInfo.lineStart && fontInfo.anchorEq && fontInfo.overflow <= 2, JSON.stringify(fontInfo));

  const oldFirstResize = await page.evaluate(() => window.__reader.state.pages[0].start);
  await page.setViewportSize({ width: 900, height: 700 });
  await page.waitForTimeout(500);
  const resizeInfo = await page.evaluate((oldFirst) => {
    const s = window.__reader.state;
    const pg = s.pages[s.index];
    return { oldFirst, start: pg.start, end: pg.end, anchor: s.anchor,
      onScreen: pg.start <= oldFirst && oldFirst < pg.end,
      lineStart: pg.start === pg.lines[0].start, anchorEq: s.anchor === pg.start,
      overflow: document.getElementById('page').scrollHeight - document.getElementById('page').clientHeight };
  }, oldFirstResize);
  ok('area resize keeps old first char on screen and starts at its line start',
    resizeInfo.onScreen && resizeInfo.lineStart && resizeInfo.anchorEq && resizeInfo.overflow <= 2, JSON.stringify(resizeInfo));

  // full coverage still holds after reflow
  const reflowCover = await page.evaluate(async () => {
    const r = window.__reader; const C = r.core;
    // walk forward to EOF from the reflowed anchor screen
    let guard = 0;
    while (r.state.pages[r.state.index].end < r.state.parsed.length && guard++ < 500) r.go(1);
    const pages = r.state.pages;
    let tiling = true;
    // the ledger is a chain starting at the reflow anchor; check its tail tiles to EOF
    for (let i = 1; i < pages.length; i++) if (pages[i].start !== pages[i - 1].end) tiling = false;
    return { tiling, lastEnd: pages[pages.length - 1].end, total: r.state.parsed.length, n: pages.length };
  });
  ok('after reflow the lazy chain still tiles to EOF', reflowCover.tiling && reflowCover.lastEnd === reflowCover.total,
    JSON.stringify(reflowCover));

  /* ---------- 8. mixed CN/EN spans stay per code point ---------- */
  const wordCheck = await page.evaluate(() => {
    const bad = [];
    document.querySelectorAll('#page .ch').forEach((sp) => {
      if (/[A-Za-z]/.test(sp.textContent) && !/^[A-Za-z0-9’'.-]+$/.test(sp.textContent)) bad.push(sp.textContent);
    });
    return { bad, sample: document.getElementById('page').textContent.slice(0, 40) };
  });
  ok('per-char spans keep latin letters isolated from CJK chars', wordCheck.bad.length === 0, JSON.stringify(wordCheck.bad));

  /* ---------- 9. long-sample route used by the demo button ---------- */
  const longStatus = await page.evaluate(async () => {
    const res = await fetch('/api/long-sample');
    const t = await res.text();
    const parsed = window.__reader.core.parseInput(t);
    return { status: res.status, chars: parsed.length, markers: parsed.markers.length,
      maxPara: Math.max.apply(null, parsed.paras.filter((p) => !p.blank).map((p) => Array.from(p.text).length)) };
  });
  ok('/api/long-sample serves the ~100k workload with <=500-char paragraphs',
    longStatus.status === 200 && longStatus.chars >= 90000 && longStatus.maxPara <= 500 && longStatus.markers >= 20,
    JSON.stringify(longStatus));

  await page.screenshot({ path: '/tmp/reader-e2e-shot.png', fullPage: false });
  await browser.close();

  console.log('\n' + passed + ' e2e checks passed, ' + failures.length + ' failed');
  if (failures.length) {
    failures.forEach((f) => console.log('  - ' + f));
    process.exit(1);
  }
})().catch((e) => { console.error(e); process.exit(1); });
