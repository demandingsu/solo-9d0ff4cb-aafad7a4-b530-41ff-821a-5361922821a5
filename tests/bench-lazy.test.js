/*
 * On-demand pagination benchmark / verification for the 100k-char workload.
 *
 * Runs against a live server (default http://127.0.0.1:8000) and writes
 * tests/bench-results.json plus a human-readable summary.
 *
 *   BASE_URL=http://127.0.0.1:8000 \
 *   PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
 *   LD_LIBRARY_PATH=/tmp/chromelibs/usr/lib/x86_64-linux-gnu:/tmp/chromelibs/lib/x86_64-linux-gnu \
 *   node tests/bench-lazy.test.js
 *
 * The Playwright module is loaded from /tmp/pw when present (same convention
 * as tests/e2e.test.js), otherwise from the ambient node_modules.
 */
'use strict';

const fs = require('fs');
const path = require('path');

let chromium;
try {
  ({ chromium } = require('/tmp/pw/node_modules/playwright'));
} catch (e) {
  ({ chromium } = require('playwright'));
}

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8000';
const FIXTURE = process.env.LONG_FIXTURE || path.join(__dirname, 'fixtures', 'long100k.txt');
const OUT_JSON = path.join(__dirname, 'bench-results.json');

const results = {
  startedAt: new Date().toISOString(),
  base: BASE,
  fixture: FIXTURE,
  checks: [],
  phases: {}
};

let passed = 0;
const failures = [];
function check(name, cond, extra) {
  const rec = { name, ok: !!cond, extra: extra === undefined ? null : extra };
  results.checks.push(rec);
  if (cond) { passed++; console.log('  ok - ' + name); }
  else { failures.push(name); console.log('  FAIL - ' + name + (extra ? ' :: ' + JSON.stringify(extra) : '')); }
}

// Strip marker tags from a cloned #page and return its visible text.
function stripPageText(root) {
  const clone = root.cloneNode(true);
  clone.querySelectorAll('.pbreak').forEach((n) => n.remove());
  return clone.textContent;
}

(async () => {
  const longText = fs.readFileSync(FIXTURE, 'utf8');
  const C = require(path.join(__dirname, '..', 'app', 'static', 'js', 'core.js'));
  const parsed = C.parseInput(longText);
  const full = parsed.paras.filter((p) => !p.blank).map((p) => p.text).join('');
  const fullCps = C.codePoints(full);
  const targetMarker = parsed.markers.reduce((best, m) =>
    Math.abs(m.offset - parsed.length * 0.9) < Math.abs(best.offset - parsed.length * 0.9) ? m : best,
    parsed.markers[0]);
  const midMarker = parsed.markers.reduce((best, m) =>
    Math.abs(m.offset - parsed.length * 0.5) < Math.abs(best.offset - parsed.length * 0.5) ? m : best,
    parsed.markers[0]);

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });

  await page.goto(BASE + '/', { waitUntil: 'networkidle' });

  /* ---------------- Phase 1: open the long manuscript ---------------- */
  console.log('\n[1] open long manuscript (' + parsed.length + ' chars, ' +
    parsed.markers.length + ' markers, max para ' +
    Math.max.apply(null, parsed.paras.filter((p) => !p.blank).map((p) => C.codePoints(p.text).length)) + ')');

  const openTiming = await page.evaluate((t) => {
    const t0 = performance.now();
    window.__reader.loadText(t);
    return { ms: Math.round((performance.now() - t0) * 10) / 10 };
  }, longText);
  await page.waitForTimeout(100);

  const openInfo = await page.evaluate(() => {
    const r = window.__reader;
    const s = r.state;
    const pg = s.pages[s.index];
    const pe = document.getElementById('page');
    const ev = r.stats.events.filter((e) => e.name === 'open').pop();
    return {
      openEvent: ev,
      pageStart: pg.start, pageEnd: pg.end, lines: pg.lines.length,
      ribbonAtRest: r.ribbonCharNodes(),
      peakNodesAll: r.stats.peakNodes,
      capViolations: r.stats.capViolations,
      overflowY: pe.scrollHeight - pe.clientHeight,
      overflowX: pe.scrollWidth - pe.clientWidth,
      pos: document.getElementById('pos').textContent
    };
  });
  results.phases.open = { timingMs: openTiming.ms, ...openInfo };
  console.log('    open event:', JSON.stringify(openInfo.openEvent));
  console.log('    first screen:', JSON.stringify({ start: openInfo.pageStart, end: openInfo.pageEnd, lines: openInfo.lines }));

  check('open renders first screen immediately (page starts at offset 0)', openInfo.pageStart === 0);
  check('open measurement peak ribbon char nodes <= 4000', openInfo.peakNodesAll <= 4000, openInfo.peakNodesAll);
  check('open action peak <= 4000', openInfo.openEvent && openInfo.openEvent.peakNodes <= 4000, openInfo.openEvent);
  check('ribbon nodes released after measurement (rest count 0)', openInfo.ribbonAtRest === 0, openInfo.ribbonAtRest);
  check('no node-cap violation ever', openInfo.capViolations === 0, openInfo.capViolations);
  check('first screen does not overflow reading box vertically', openInfo.overflowY <= 2, openInfo.overflowY);
  check('first screen does not overflow horizontally', openInfo.overflowX <= 2, openInfo.overflowX);
  check('position indicator shows concrete position before total is known', /当前屏/.test(openInfo.pos) && /字\s*0/.test(openInfo.pos), openInfo.pos);
  check('no page errors after open', pageErrors.length === 0, pageErrors.slice(0, 3));

  // Direct equivalence: incremental assembly vs a one-shot raw full-ribbon
  // measurement of the first 24 content paragraphs (same marker-aware markup).
  const equivOpen = await page.evaluate(() => {
    const r = window.__reader; const C = r.core;
    const parsed = r.state.parsed;
    const ribbon = document.getElementById('ribbon');
    const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const markerHtml = (o) => {
      const m = parsed.markers.find((x) => x.offset === o);
      return m ? '<span class="pbreak"><span class="pbreak-tag">纸书第 ' + m.num + ' 页</span></span>' : '';
    };
    const idxs = parsed.paras.map((p, i) => ({ p, i })).filter((x) => !x.p.blank).slice(0, 24).map((x) => x.i);
    let html = '';
    idxs.forEach((pi) => {
      const p = parsed.paras[pi]; const chars = C.codePoints(p.text);
      html += '<p class="para">';
      for (let k = 0; k < chars.length; k++) html += markerHtml(p.start + k) + '<span class="ch">' + esc(chars[k]) + '</span>';
      html += '</p><i class="measure-tail"></i>';
    });
    ribbon.innerHTML = html;
    void ribbon.offsetHeight;
    // Independent one-shot model: measured line breaks (offsetTop groups) plus
    // TRUE line-box geometry from computed line-height and real paragraph gaps.
    const raw = [];
    let y = 0;
    ribbon.querySelectorAll('p.para').forEach((node, pi2) => {
      const spans = node.querySelectorAll('.ch');
      const para = parsed.paras[idxs[pi2]];
      const lh = parseFloat(getComputedStyle(node).lineHeight) || (1.8 * r.state.size);
      const gap = parseFloat(getComputedStyle(node).marginBottom) || 0;
      const groups = [];
      let cur = null;
      for (let k = 0; k < spans.length; k++) {
        const top = spans[k].offsetTop;
        const off = para.start + k;
        if (!cur || cur.rawTop !== top) { if (cur) groups.push(cur); cur = { rawTop: top, start: off, end: off + 1 }; }
        else cur.end = off + 1;
      }
      if (cur) groups.push(cur);
      groups.forEach((g, j) => {
        raw.push({ start: g.start, end: g.end, top: y + j * lh, bottom: y + (j + 1) * lh });
      });
      y += groups.length * lh + gap;
    });
    const H = document.getElementById('page').clientHeight;
    const fullFirst = C.paginate(raw, H)[0];
    const engineFirst = r.state.pages[0];
    ribbon.innerHTML = '';
    return { rawFirstEnd: fullFirst.end, engineFirstEnd: engineFirst.end, match: fullFirst.end === engineFirst.end, H: Math.round(H) };
  });
  results.phases.equivalenceOpen = equivOpen;
  check('incremental coordinates match one-shot ribbon pagination (open run)', equivOpen.match, equivOpen);

  /* ---------------- Phase 2: far printed-page jump ---------------- */
  console.log('\n[2] far jump to printed page #' + targetMarker.num + ' at offset ' + targetMarker.offset +
    ' (~' + (targetMarker.offset / parsed.length * 100).toFixed(1) + '%)');

  const sigBeforeJump = await page.evaluate(() => {
    const s = window.__reader.state;
    return JSON.stringify({ idx: s.index, page: s.pages[s.index] });
  });
  await page.evaluate((n) => window.__reader.jump(n), targetMarker.num);
  await page.waitForTimeout(120);

  const jumpInfo = await page.evaluate((m) => {
    const r = window.__reader; const s = r.state;
    const pg = s.pages[s.index];
    const ev = r.stats.events.filter((e) => e.name === 'jump:p' + m.num).pop();
    const clone = document.getElementById('page').cloneNode(true);
    clone.querySelectorAll('.pbreak').forEach((n) => n.remove());
    const shown = clone.textContent;
    const tag = document.querySelector('#page .pbreak[data-num="' + m.num + '"]');
    const pe = document.getElementById('page');
    return {
      event: ev, pageStart: pg.start, pageEnd: pg.end, anchor: s.anchor,
      shownHead: shown.trimStart().slice(0, 12),
      tagPresent: !!tag,
      tagFlash: !!document.querySelector('#page .pbreak.flash[data-num="' + m.num + '"]'),
      overflowY: pe.scrollHeight - pe.clientHeight,
      ribbonAtRest: r.ribbonCharNodes(),
      pos: document.getElementById('pos').textContent
    };
  }, targetMarker);
  const firstChar = fullCps[targetMarker.offset];
  results.phases.farJump = { target: targetMarker, ...jumpInfo };
  await page.screenshot({ path: path.join(__dirname, 'bench-far-jump.png') });
  console.log('    jump event:', JSON.stringify(jumpInfo.event));
  console.log('    screen:', JSON.stringify({ start: jumpInfo.pageStart, end: jumpInfo.pageEnd, shownHead: jumpInfo.shownHead, firstChar }));

  check('far jump screen starts exactly at marker offset (reads from page first char)',
    jumpInfo.pageStart === targetMarker.offset && jumpInfo.anchor === targetMarker.offset,
    { pageStart: jumpInfo.pageStart, target: targetMarker.offset });
  check('rendered far-jump screen begins with the printed page first char',
    jumpInfo.shownHead.startsWith(firstChar), { firstChar, shownHead: jumpInfo.shownHead });
  check('requested printed-page marker tag is rendered', jumpInfo.tagPresent);
  check('jump measurement range is localized at the far target (no early-text measurement)',
    jumpInfo.event && jumpInfo.event.offMin >= targetMarker.offset - 2 &&
    jumpInfo.event.offMax <= targetMarker.offset + 6000,
    jumpInfo.event);
  check('far-jump action measured <= 4000 char nodes peak', jumpInfo.event && jumpInfo.event.peakNodes <= 4000, jumpInfo.event);
  check('far-jump action measured only neighboring paragraphs (<= 6 paragraph builds)',
    jumpInfo.event && jumpInfo.event.paragraphs <= 6, jumpInfo.event);
  check('far-jump screen fits without vertical overflow', jumpInfo.overflowY <= 2, jumpInfo.overflowY);
  check('ribbon empty after far jump', jumpInfo.ribbonAtRest === 0);
  check('position line shows current char position after jump',
    /当前屏/.test(jumpInfo.pos) && jumpInfo.pos.includes(String(targetMarker.offset)), jumpInfo.pos);

  // Missing page number: toast + stay exactly where we are.
  const missingNum = 99999;
  const sigBeforeMissing = await page.evaluate(() => {
    const s = window.__reader.state;
    return JSON.stringify({ idx: s.index, page: s.pages[s.index] });
  });
  const eventsBeforeMissing = await page.evaluate(() => window.__reader.stats.events.length);
  await page.fill('#jumpInput', String(missingNum));
  await page.click('#btnJump');
  await page.waitForTimeout(300);
  const sigAfterMissing = await page.evaluate(() => {
    const s = window.__reader.state;
    return JSON.stringify({ idx: s.index, page: s.pages[s.index] });
  });
  const eventsAfterMissing = await page.evaluate(() => window.__reader.stats.events.length);
  const toastText = await page.locator('#toast').textContent();
  check('missing printed page leaves the exact same screen', sigBeforeMissing === sigAfterMissing);
  check('missing page shows a 找不到 toast', /找不到/.test(toastText), toastText);
  check('failed jump triggers no measurement action', eventsBeforeMissing === eventsAfterMissing,
    { before: eventsBeforeMissing, after: eventsAfterMissing });

  /* ---------------- Phase 3: round trip + node release ---------------- */
  console.log('\n[3] round trip around the far-jumped screen');
  const rtSig0 = await page.evaluate(() => {
    const s = window.__reader.state;
    return JSON.stringify({ idx: s.index, page: s.pages[s.index] });
  });
  const rtText0 = await page.evaluate(stripPageText, await page.$('#page'));
  for (let i = 0; i < 3; i++) { await page.click('#btnNext'); await page.waitForTimeout(40); }
  const rtMoved = await page.evaluate(() => window.__reader.state.index);
  for (let i = 0; i < 3; i++) { await page.click('#btnPrev'); await page.waitForTimeout(40); }
  const rtSig1 = await page.evaluate(() => {
    const s = window.__reader.state;
    return JSON.stringify({ idx: s.index, page: s.pages[s.index] });
  });
  const rtText1 = await page.evaluate(stripPageText, await page.$('#page'));
  check('three next clicks moved the ledger forward', rtMoved === 3, rtMoved);
  check('three prev clicks restore the exact cached screen signature', rtSig0 === rtSig1, { rtSig0, rtSig1 });
  check('returned screen shows identical text', rtText0 === rtText1);

  // Explicitly release whatever the ribbon still holds (it is already empty
  // after each build) and clear it again; cached screens must still render.
  const afterRelease = await page.evaluate(() => {
    const r = window.__reader;
    document.getElementById('ribbon').innerHTML = '';
    const before = document.getElementById('page').textContent;
    r.go(1); r.go(-1);
    const after = document.getElementById('page').textContent;
    return { ribbon: r.ribbonCharNodes(), same: before === after,
      sig: JSON.stringify({ idx: r.state.index, page: r.state.pages[r.state.index] }) };
  });
  check('round trip works after forcing ribbon node release', afterRelease.ribbon === 0 && afterRelease.same, afterRelease);
  results.phases.roundTrip = { rtSig0, rtSig1, exact: rtSig0 === rtSig1, afterRelease };

  // Backward expansion from a jumped mid-book screen must tile contiguously.
  const backExpand = await page.evaluate(() => {
    const r = window.__reader;
    const s = r.state;
    const start = s.pages[0].start; // jumped screen is ledger head at index 0
    const p0 = s.pages[0];
    r.go(-1); // expand one previous screen
    const pPrev = s.pages[0];
    return { jumpStart: p0.start, prevEnd: pPrev.end, contiguous: pPrev.end === p0.start,
      prevStart: pPrev.start, movedIndex: s.index, chainLen: s.pages.length };
  });
  check('lazy backward screen is contiguous with the jumped screen (no gap/overlap)',
    backExpand.contiguous && backExpand.prevStart < backExpand.jumpStart, backExpand);
  results.phases.backwardExpand = backExpand;

  /* ---------------- Phase 4: full-book forward walk, 不重不漏 + fit ---------------- */
  console.log('\n[4] fresh open and walk every screen to EOF (coverage + fit)');
  const walk = await page.evaluate((t) => {
    const r = window.__reader; const C = r.core;
    r.loadText(t);
    const parsed = r.state.parsed;
    const full = C.codePoints(parsed.paras.filter((p) => !p.blank).map((p) => p.text).join('')).join('');
    const rows = [];
    let concat = '';
    let maxOY = 0, maxOX = 0;
    let guard = 0;
    const t0 = performance.now();
    for (;;) {
      const s = r.state;
      const pg = s.pages[s.index];
      const root = document.getElementById('page');
      const clone = root.cloneNode(true);
      clone.querySelectorAll('.pbreak').forEach((n) => n.remove());
      const shown = clone.textContent;
      const expected = C.codePoints(full.slice(0)).slice(pg.start, pg.end).join('');
      const oy = root.scrollHeight - root.clientHeight;
      const ox = root.scrollWidth - root.clientWidth;
      maxOY = Math.max(maxOY, oy); maxOX = Math.max(maxOX, ox);
      rows.push({ i: s.index, start: pg.start, end: pg.end, match: shown === expected,
        overflowY: oy, overflowX: ox, lines: pg.lines.length });
      concat += shown;
      if (pg.end >= parsed.length) break;
      r.go(1);
      if (++guard > 5000) break;
    }
    return {
      screens: rows.length, ms: Math.round((performance.now() - t0) * 10),
      concatEqual: concat === full, concatLen: concat.length, fullLen: full.length,
      maxOverflowY: maxOY, maxOverflowX: maxOX,
      mismatches: rows.filter((x) => !x.match).slice(0, 5),
      worstOverflow: rows.slice().sort((a, b) => b.overflowY - a.overflowY).slice(0, 3),
      intervalsTiling: rows.every((r2, i) => i === 0 ? r2.start === 0 : r2.start === rows[i - 1].end),
      lastEnd: rows[rows.length - 1].end, total: parsed.length
    };
  }, longText);
  results.phases.fullWalk = walk;
  console.log('    walked', walk.screens, 'screens in', walk.ms, 'ms; concat', walk.concatLen + '/' + walk.fullLen,
    'maxOverflowY', walk.maxOverflowY, 'maxOverflowX', walk.maxOverflowX);
  check('every screen renders exactly its [start,end) slice', walk.mismatches.length === 0, walk.mismatches);
  check('concatenation of all screens equals the full 100k text (不重不漏)', walk.concatEqual,
    { concatLen: walk.concatLen, fullLen: walk.fullLen });
  check('screen intervals tile 0..length without gap/overlap', walk.intervalsTiling && walk.lastEnd === walk.total,
    { lastEnd: walk.lastEnd, total: walk.total });
  check('all screens fit vertically (max overflow <= 2px)', walk.maxOverflowY <= 2, walk.worstOverflow);
  check('all screens fit horizontally (max overflow <= 2px)', walk.maxOverflowX <= 2, walk.maxOverflowX);

  const statsAfterWalk = await page.evaluate(() => ({
    peakNodes: window.__reader.stats.peakNodes,
    capViolations: window.__reader.stats.capViolations,
    builds: window.__reader.stats.builds,
    paragraphs: window.__reader.stats.paragraphs,
    charsMeasured: window.__reader.stats.charsMeasured
  }));
  results.phases.statsAfterFullWalk = statsAfterWalk;
  check('cumulative ribbon peak never exceeds 4000 across the whole book walk', statsAfterWalk.peakNodes <= 4000, statsAfterWalk);

  /* ---------------- Phase 5: reflow on font size + viewport resize ---------------- */
  console.log('\n[5] reflow: font growth and viewport resize anchor invariants');
  await page.evaluate((t) => window.__reader.loadText(t), longText);
  await page.waitForTimeout(50);
  await page.evaluate((n) => window.__reader.jump(n), midMarker.num);
  await page.waitForTimeout(100);
  const oldFirstFont = await page.evaluate(() => window.__reader.state.pages[0].start);
  await page.evaluate(() => window.__reader.setSize(44));
  await page.waitForTimeout(500); // rAF relayout
  const fontReflow = await page.evaluate((oldFirst) => {
    const r = window.__reader; const s = r.state;
    const pg = s.pages[s.index];
    const pe = document.getElementById('page');
    const ev = r.stats.events.filter((e) => e.name === 'reflow').pop();
    const lineStart = pg.lines[0].start;
    return { oldFirst, pageStart: pg.start, pageEnd: pg.end, anchor: s.anchor,
      oldCharOnScreen: pg.start <= oldFirst && oldFirst < pg.end,
      startIsFirstLine: pg.start === lineStart, anchorEqualsStart: s.anchor === pg.start,
      overflowY: pe.scrollHeight - pe.clientHeight, event: ev, size: s.size,
      pos: document.getElementById('pos').textContent };
  }, oldFirstFont);
  results.phases.fontReflow = fontReflow;
  console.log('    font reflow:', JSON.stringify({ old: oldFirstFont, ...fontReflow.event && { evChars: fontReflow.event.chars, evPeak: fontReflow.event.peakNodes } }));
  check('font growth: old first char stays on the new screen', fontReflow.oldCharOnScreen, fontReflow);
  check('font growth: new screen starts at the containing line start and anchor realigns',
    fontReflow.startIsFirstLine && fontReflow.anchorEqualsStart && fontReflow.pageStart <= oldFirstFont, fontReflow);
  check('font growth reflow measurement peak <= 4000', fontReflow.event && fontReflow.event.peakNodes <= 4000, fontReflow.event);
  check('font growth screen fits', fontReflow.overflowY <= 2, fontReflow.overflowY);

  const oldFirstResize = await page.evaluate(() => window.__reader.state.pages[0].start);
  await page.setViewportSize({ width: 900, height: 700 });
  await page.waitForTimeout(600);
  const resizeReflow = await page.evaluate((oldFirst) => {
    const r = window.__reader; const s = r.state;
    const pg = s.pages[s.index];
    const pe = document.getElementById('page');
    const evs = r.stats.events.filter((e) => e.name === 'reflow');
    return { oldFirst, pageStart: pg.start, pageEnd: pg.end, anchor: s.anchor,
      oldCharOnScreen: pg.start <= oldFirst && oldFirst < pg.end,
      startIsFirstLine: pg.start === pg.lines[0].start, anchorEqualsStart: s.anchor === pg.start,
      overflowY: pe.scrollHeight - pe.clientHeight, event: evs[evs.length - 1],
      boxH: r.state.box.height, pos: document.getElementById('pos').textContent };
  }, oldFirstResize);
  results.phases.resizeReflow = resizeReflow;
  check('resize: old first char stays on the new screen', resizeReflow.oldCharOnScreen, resizeReflow);
  check('resize: new screen starts at the line start and anchor realigns',
    resizeReflow.startIsFirstLine && resizeReflow.anchorEqualsStart, resizeReflow);
  check('resize reflow measurement peak <= 4000', resizeReflow.event && resizeReflow.event.peakNodes <= 4000, resizeReflow.event);
  check('resize screen fits', resizeReflow.overflowY <= 2, resizeReflow.overflowY);

  // Round trip stays exact under the new layout.
  const reSig = await page.evaluate(() => JSON.stringify({ i: window.__reader.state.index, p: window.__reader.state.pages[0] }));
  await page.click('#btnNext'); await page.waitForTimeout(60);
  await page.click('#btnPrev'); await page.waitForTimeout(60);
  const reSig2 = await page.evaluate(() => JSON.stringify({ i: window.__reader.state.index, p: window.__reader.state.pages[0] }));
  check('round trip exact after reflow', reSig === reSig2);

  // Back to a desktop viewport for the pathological-paragraph phase.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(400);

  /* ---------------- Phase 6: hard cap with one >4000-char paragraph ---------------- */
  console.log('\n[6] out-of-contract text: one 9000+ char paragraph (chunked fallback)');
  const bigPara = '中文长段' + '字'.repeat(6000) + ' English-words '.repeat(380) + '结尾。';
  const bigText = '【p1】\n' + bigPara + '\n\n【p2】\n尾段只有几个字，用于验证长段之后仍可分页。\n';
  const bigInfo = await page.evaluate((t) => {
    const r = window.__reader;
    const before = r.stats.capViolations;
    r.loadText(t);
    const openEv = r.stats.events.filter((e) => e.name === 'open').pop();
    const root = document.getElementById('page');
    return {
      paraLen: Array.from(t.split('\n')[1]).length,
      openPeak: openEv.peakNodes, openChars: openEv.chars, openParagraphs: openEv.paragraphs,
      ribbon: r.ribbonCharNodes(), capViolations: r.stats.capViolations - before,
      overflowY: root.scrollHeight - root.clientHeight,
      firstStart: r.state.pages[0].start
    };
  }, bigText);
  results.phases.longParagraph = bigInfo;
  console.log('    big paragraph length:', bigInfo.paraLen, 'open peak:', bigInfo.openPeak, 'violations:', bigInfo.capViolations);
  check('single >4000-char paragraph never puts >4000 char nodes in the ribbon',
    bigInfo.openPeak <= 4000 && bigInfo.ribbon === 0 && bigInfo.capViolations === 0, bigInfo);

  const bigWalk = await page.evaluate((t) => {
    const r = window.__reader; const C = r.core;
    r.loadText(t);
    const parsed = r.state.parsed;
    const full = C.codePoints(parsed.paras.filter((p) => !p.blank).map((p) => p.text).join('')).join('');
    let concat = ''; let maxOY = 0; let n = 0; let bad = [];
    for (let g = 0; g < 2000; g++) {
      const pg = r.state.pages[r.state.index];
      const clone = document.getElementById('page').cloneNode(true);
      clone.querySelectorAll('.pbreak').forEach((x) => x.remove());
      const shown = clone.textContent;
      const expected = C.codePoints(full).slice(pg.start, pg.end).join('');
      if (shown !== expected) bad.push({ i: n, start: pg.start, end: pg.end });
      maxOY = Math.max(maxOY, document.getElementById('page').scrollHeight - document.getElementById('page').clientHeight);
      concat += shown; n++;
      if (pg.end >= parsed.length) break;
      r.go(1);
    }
    return { screens: n, concatEqual: concat === full, bad: bad.slice(0, 3), maxOverflowY: maxOY, total: parsed.length };
  }, bigText);
  results.phases.longParagraphWalk = bigWalk;
  check('chunked long paragraph: full walk covers text exactly and fits',
    bigWalk.concatEqual && bigWalk.bad.length === 0 && bigWalk.maxOverflowY <= 2, bigWalk);

  /* ---------------- finish ---------------- */
  results.pageErrors = pageErrors;
  results.summary = { passed, failed: failures.length, failures };
  results.finishedAt = new Date().toISOString();
  fs.writeFileSync(OUT_JSON, JSON.stringify(results, null, 2));
  await page.screenshot({ path: path.join(__dirname, 'bench-long-paragraph.png') });
  await browser.close();

  console.log('\n========================================');
  console.log('BENCH SUMMARY: ' + passed + ' checks passed, ' + failures.length + ' failed');
  console.log('results written to ' + OUT_JSON);
  if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
