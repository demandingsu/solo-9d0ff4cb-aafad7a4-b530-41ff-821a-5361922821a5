/*
 * End-to-end self-test against a running Flask server.
 * Requires: PLAYWRIGHT_BROWSERS_PATH set when browsers live outside ~/.cache.
 * Run: BASE_URL=http://127.0.0.1:8000 node tests/e2e.test.js
 */
'use strict';

const { chromium } = require('/tmp/pw/node_modules/playwright');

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

// Concatenate the visible text of a screen page, dropping marker tag text.
async function visibleText(page) {
  return page.evaluate(() => {
    const root = document.getElementById('page');
    const clone = root.cloneNode(true);
    clone.querySelectorAll('.pbreak').forEach((n) => n.remove());
    return clone.textContent;
  });
}

async function pageCount(page) {
  return page.evaluate(() => window.__reader.state.pages.length);
}

async function currentIndex(page) {
  return page.evaluate(() => window.__reader.state.index);
}

async function screenSignature(page) {
  return page.evaluate(() => {
    const s = window.__reader.state;
    return { idx: s.index, anchor: s.anchor, page: JSON.stringify(s.pages[s.index]) };
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => failures.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') failures.push('console: ' + m.text()); });

  await page.goto(BASE + '/', { waitUntil: 'networkidle' });

  // load the shipped sample via the API + reader entry point
  const sample = await (await fetch(BASE + '/api/sample')).text();
  await page.evaluate((t) => window.__reader.loadText(t), sample);
  await page.waitForTimeout(150);

  /* ---------- 1. pagination sanity: pages exist, coverage no dup/no gap ---------- */
  const layoutInfo = await page.evaluate(() => {
    const s = window.__reader.state;
    const pages = s.pages;
    let noGap = true;
    for (let i = 1; i < pages.length; i++) {
      if (pages[i].start !== pages[i - 1].end) noGap = false;
    }
    const lastEnd = pages[pages.length - 1].end;
    return {
      n: pages.length,
      first: pages[0].start,
      lastEnd,
      total: s.parsed.length,
      noGap,
      startsSorted: pages.every((p, i) => i === 0 || p.start > pages[i - 1].start)
    };
  });
  ok('paginated into multiple screen pages', layoutInfo.n > 1, JSON.stringify(layoutInfo));
  ok('pages start at offset 0 and end exactly at EOF', layoutInfo.first === 0 && layoutInfo.lastEnd === layoutInfo.total);
  ok('page intervals have no gap and no overlap', layoutInfo.noGap && layoutInfo.startsSorted);

  /* ---------- 2. every screen page: rendered text equals the offsets it claims ---------- */
  const renderChecks = await page.evaluate(async () => {
    const s = window.__reader;
    const C = s.core;
    const all = [];
    // rebuild the full visible string from paragraphs
    const full = s.state.parsed.paras.filter((p) => !p.blank).map((p) => p.text).join('');
    for (let i = 0; i < s.state.pages.length; i++) {
      s.go(i - s.state.index); // walk to page i
      await new Promise((r) => setTimeout(r, 0));
      const pg = s.state.pages[s.state.index];
      const clone = document.getElementById('page').cloneNode(true);
      clone.querySelectorAll('.pbreak').forEach((n) => n.remove());
      const shown = clone.textContent;
      const expected = full.slice(pg.start, pg.end);
      all.push({ i, match: shown === expected, shownLen: shown.length, wantLen: expected.length });
    }
    return all;
  });
  ok('every screen page renders exactly its [start,end) slice',
    renderChecks.every((r) => r.match),
    JSON.stringify(renderChecks.find((r) => !r.match)));
  // concatenation equals whole text -> 不重不漏
  const concat = await page.evaluate(async () => {
    const s = window.__reader;
    let out = '';
    for (let i = 0; i < s.state.pages.length; i++) {
      s.go(i - s.state.index);
      await new Promise((r) => setTimeout(r, 0));
      const clone = document.getElementById('page').cloneNode(true);
      clone.querySelectorAll('.pbreak').forEach((n) => n.remove());
      out += clone.textContent;
    }
    const full = s.state.parsed.paras.filter((p) => !p.blank).map((p) => p.text).join('');
    return { equal: out === full, outLen: out.length, fullLen: full.length };
  });
  ok('concatenation of all screen pages equals the full text (不重不漏)', concat.equal,
    `len ${concat.outLen} vs ${concat.fullLen}`);

  /* ---------- 3. jump by printed page number ---------- */
  await page.evaluate(() => window.__reader.go(-window.__reader.state.index)); // back to first
  await page.fill('#jumpInput', '3');
  await page.click('#btnJump');
  await page.waitForTimeout(100);
  const jump3 = await page.evaluate(() => {
    const s = window.__reader.state;
    const marker = s.parsed.markers.find((m) => m.num === 3);
    const pg = s.pages[s.index];
    return { offset: marker.offset, pageStart: pg.start, pageEnd: pg.end, anchor: s.anchor };
  });
  ok('jump to printed p3 opens the screen page containing p3 first char',
    jump3.pageStart <= jump3.offset && jump3.offset < jump3.pageEnd && jump3.anchor === jump3.pageStart,
    JSON.stringify(jump3));
  const firstChar3 = await page.evaluate(() => {
    const s = window.__reader.state;
    const m = s.parsed.markers.find((x) => x.num === 3);
    const full = s.parsed.paras.filter((p) => !p.blank).map((p) => p.text).join('');
    return full[m.offset];
  });
  const shown3 = (await visibleText(page)).trimStart();
  ok('p3 screen renders from the printed page first char (page start == marker offset)',
    shown3.startsWith(firstChar3),
    `first=${firstChar3} shown=${shown3.slice(0, 6)}`);
  const breakTags = await page.locator('.pbreak-tag').allTextContents();
  ok('printed break marker for p3 is shown on the page', breakTags.some((t) => t.includes('3')), JSON.stringify(breakTags));
  // the flash animation must target the requested printed page, not just the first marker
  await page.fill('#jumpInput', '4');
  await page.click('#btnJump');
  await page.waitForTimeout(100);
  const flashNum = await page.evaluate(() => {
    const f = document.querySelector('.pbreak.flash');
    return f ? f.getAttribute('data-num') : null;
  });
  ok('jump highlights exactly the requested printed-page marker (p4)', flashNum === '4', 'flash=' + flashNum);

  /* ---------- 4. missing page number: stay where you are ---------- */
  const before = await screenSignature(page);
  await page.fill('#jumpInput', '99');
  await page.click('#btnJump');
  await page.waitForTimeout(300);
  const after = await screenSignature(page);
  ok('missing printed page 99 leaves reader on the same page',
    JSON.stringify(before) === JSON.stringify(after), JSON.stringify({ before, after }));
  const toastText = await page.locator('#toast').textContent();
  ok('toast explains the page number was not found', /找不到/.test(toastText), toastText);

  // a number input cannot carry non-numeric text; simulate empty submit (parseInt -> NaN)
  await page.fill('#jumpInput', '');
  await page.click('#btnJump');
  await page.waitForTimeout(100);
  const after2 = await screenSignature(page);
  ok('empty page number also leaves reader in place', JSON.stringify(after2) === JSON.stringify(after));

  /* ---------- 5. round trip: next then prev restores exactly the same page ---------- */
  const sigBefore = await screenSignature(page);
  const textBefore = await visibleText(page);
  await page.click('#btnNext');
  await page.waitForTimeout(80);
  const moved = await currentIndex(page);
  await page.click('#btnPrev');
  await page.waitForTimeout(80);
  const sigAfter = await screenSignature(page);
  const textAfter = await visibleText(page);
  ok('next-page actually moved forward', moved === sigBefore.idx + 1);
  ok('prev returns to the exact same page (same index/anchor/page interval)',
    JSON.stringify(sigBefore) === JSON.stringify(sigAfter));
  ok('returned page shows identical text', textBefore === textAfter);

  // multi-step round trip from first to last and back
  await page.evaluate(() => { const s = window.__reader; s.go(-s.state.index); });
  const firstSig = await screenSignature(page);
  const n = await pageCount(page);
  for (let i = 0; i < n - 1; i++) await page.click('#btnNext');
  await page.waitForTimeout(50);
  ok('reached last screen page', (await currentIndex(page)) === n - 1);
  for (let i = 0; i < n - 1; i++) await page.click('#btnPrev');
  await page.waitForTimeout(50);
  ok('walk back to first restores the exact first page',
    JSON.stringify(await screenSignature(page)) === JSON.stringify(firstSig));

  /* ---------- 6. reflow: font size / area change keeps current first char on screen ----------
   * Invariant: the char that was the first visible char before a reflow must
   * (a) still be on the screen page afterwards, and (b) the new page must start
   * at that char's line start in the NEW layout. Line breaks themselves change
   * with width/font, so the line start is recomputed from the new line list.
   */
  async function anchorInvariants(label, oldFirstVisible) {
    const info = await page.evaluate((oldFirst) => {
      const s = window.__reader.state;
      const pg = s.pages[s.index];
      const lineStarts = new Set(s.lines.filter((L) => !L.blank).map((L) => L.start));
      return {
        pageStart: pg.start,
        anchor: s.anchor,
        onScreen: pg.start <= oldFirst && oldFirst < pg.end,
        startIsLineStart: lineStarts.has(pg.start),
        anchorEqualsStart: s.anchor === pg.start
      };
    }, oldFirstVisible);
    ok(label + ': old first char stays on screen', info.onScreen, JSON.stringify(info));
    ok(label + ': new page start is a valid line start and equals the anchor',
      info.startIsLineStart && info.anchorEqualsStart, JSON.stringify(info));
  }

  await page.evaluate(() => window.__reader.jump(4)); // go somewhere mid-book
  await page.waitForTimeout(100);
  const firstVisibleBeforeFont = await page.evaluate(
    () => window.__reader.state.pages[window.__reader.state.index].start);

  await page.click('#btnFontPlus');
  await page.click('#btnFontPlus');
  await page.waitForTimeout(300); // allow rAF relayout
  await anchorInvariants('font growth', firstVisibleBeforeFont);

  // resize the reading area (viewport change), same invariant
  const firstVisibleBeforeResize = await page.evaluate(
    () => window.__reader.state.pages[window.__reader.state.index].start);
  await page.setViewportSize({ width: 900, height: 700 });
  await page.waitForTimeout(400);
  await anchorInvariants('area resize', firstVisibleBeforeResize);

  // still full coverage after reflow
  const reflowCoverage = await page.evaluate(() => {
    const pages = window.__reader.state.pages;
    for (let i = 1; i < pages.length; i++) if (pages[i].start !== pages[i - 1].end) return false;
    return pages[0].start === 0 && pages[pages.length - 1].end === window.__reader.state.parsed.length;
  });
  ok('after reflow, pages still cover all chars without gap/overlap', reflowCoverage);

  // round trip still exact under the new layout
  const rSig = await screenSignature(page);
  await page.click('#btnNext');
  await page.waitForTimeout(80);
  await page.click('#btnPrev');
  await page.waitForTimeout(80);
  ok('round trip stays exact after reflow', JSON.stringify(await screenSignature(page)) === JSON.stringify(rSig));

  /* ---------- 7. all printed markers remain visible somewhere across pages ---------- */
  const markerCoverage = await page.evaluate(async () => {
    const s = window.__reader;
    const seen = new Set();
    for (let i = 0; i < s.state.pages.length; i++) {
      s.go(i - s.state.index);
      await new Promise((r) => setTimeout(r, 0));
      document.querySelectorAll('.pbreak-tag').forEach((t) => {
        const m = t.textContent.match(/第\s*(\d+)\s*页/);
        if (m) seen.add(Number(m[1]));
      });
    }
    const expected = s.state.parsed.markers.map((m) => m.num);
    return { seen: [...seen].sort((a, b) => a - b), expected };
  });
  ok('all 5 printed-page markers rendered across screen pages (p5 is EOF tail)',
    markerCoverage.expected.every((x) => markerCoverage.seen.includes(x)),
    JSON.stringify(markerCoverage));

  /* ---------- 8. mixed CN/EN: English words never split mid-word by our spans ---------- */
  const wordCheck = await page.evaluate(async () => {
    const s = window.__reader;
    s.go(-s.state.index);
    await new Promise((r) => setTimeout(r, 0));
    // every .ch span containing letters must contain a whole contiguous latin run
    const bad = [];
    document.querySelectorAll('#page .ch').forEach((sp) => {
      if (/[A-Za-z]/.test(sp.textContent) && !/^[A-Za-z0-9’'.-]+$/.test(sp.textContent)) {
        // a latin char must not share a span with CJK; spans are per code point anyway
        bad.push(sp.textContent);
      }
    });
    return { bad, sample: document.getElementById('page').textContent.slice(0, 40) };
  });
  ok('per-char spans keep latin letters isolated from CJK chars', wordCheck.bad.length === 0,
    JSON.stringify(wordCheck.bad));

  await page.screenshot({ path: '/tmp/reader-shot.png', fullPage: false });
  await browser.close();

  console.log('\n' + passed + ' e2e checks passed, ' + failures.length + ' failed');
  if (failures.length) {
    failures.forEach((f) => console.log('  - ' + f));
    process.exit(1);
  }
})().catch((e) => { console.error(e); process.exit(1); });
