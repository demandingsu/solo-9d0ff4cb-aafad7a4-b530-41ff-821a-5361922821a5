/*
 * reader DOM layer — on-demand pagination.
 *
 * The old version built one hidden ribbon containing the ENTIRE manuscript
 * (one <span class="ch"> per code point) and measured every line before the
 * first screen could render. This version measures one paragraph at a time
 * into the same-width ribbon, extracts its wrapped line records, and clears
 * the ribbon immediately. At any moment the measurement layer therefore holds
 * at most one paragraph's worth of character nodes (the workload contract is
 * <= 500 chars/paragraph; a hard 4,000-node cap is enforced, with a
 * continuation-aware chunked fallback for over-long paragraphs).
 *
 * Geometry is stored in JS per paragraph (paragraph-local line offsets plus
 * block height / trailing gap) and assembled into a continuous coordinate
 * frame while a screen is built. Committed screens keep their own line
 * descriptors, so once a screen is on the ledger its text and boundaries are
 * reproducible even after every ribbon node has been released.
 */
(function () {
  'use strict';

  var C = window.ReaderCore;

  var LS_TEXT = 'bigreader.text.v1';
  var LS_SIZE = 'bigreader.size.v1';
  var LS_ANCHOR = 'bigreader.anchor.v1';

  // Hard requirement: the measurement layer never keeps more than this many
  // character nodes at the same time.
  var NODE_CAP = 4000;
  // Chunk size for the defensive path that measures a single >NODE_CAP para.
  var CHUNK_CHARS = 1500;

  var state = {
    parsed: null,      // { paras, markers, length }
    size: 32,
    box: { width: 0, height: 0 },
    layoutKey: '',
    paraStore: [],      // per parsed.paras index: measured geometry for current layout
    pages: [],          // committed screen ledger, ordered by offset (contiguous chain)
    index: 0,           // current ledger position
    anchor: 0,          // first visible char offset of the current screen
    flashNum: null,     // printed page number whose break marker should flash
    seq: 0              // reflow generation guard
  };

  // Measurement instrumentation consumed by tests / the on-page stats line.
  var stats = {
    peakNodes: 0,          // max .ch nodes simultaneously present in #ribbon
    peakElements: 0,       // max total elements in #ribbon
    capViolations: 0,
    builds: 0,             // ribbon builds (one per paragraph / chunk)
    paragraphs: 0,         // paragraph measurements
    charsMeasured: 0,      // cumulative char spans ever built
    events: []             // per user action: open / jump / next / prev / reflow
  };
  var action = null;

  var els = {};

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function nowMs() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  function toast(msg) {
    var t = els.toast;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { t.classList.remove('show'); }, 1800);
  }

  /* ---------------- measurement action accounting ---------------- */

  function startAction(name) {
    action = { name: name, t0: nowMs(), paragraphs: 0, chars: 0,
      offMin: Infinity, offMax: -1, peak: 0 };
  }

  function noteBuild(info) {
    stats.builds++;
    stats.paragraphs++;
    stats.charsMeasured += info.chars;
    if (info.nodes > stats.peakNodes) stats.peakNodes = info.nodes;
    if (info.elements > stats.peakElements) stats.peakElements = info.elements;
    if (info.nodes > NODE_CAP) stats.capViolations++;
    if (action) {
      action.paragraphs++;
      action.chars += info.chars;
      if (info.nodes > action.peak) action.peak = info.nodes;
      if (info.offMin < action.offMin) action.offMin = info.offMin;
      if (info.offMax > action.offMax) action.offMax = info.offMax;
    }
  }

  function endAction(extra) {
    if (!action) return null;
    var ev = {
      name: action.name,
      ms: Math.round((nowMs() - action.t0) * 10) / 10,
      paragraphs: action.paragraphs,
      chars: action.chars,
      offMin: action.offMin === Infinity ? null : action.offMin,
      offMax: action.offMax < 0 ? null : action.offMax,
      peakNodes: action.peak
    };
    if (extra) Object.keys(extra).forEach(function (k) { ev[k] = extra[k]; });
    stats.events.push(ev);
    action = null;
    return ev;
  }

  /* ---------------- geometry helpers ---------------- */

  function contentBox() {
    var cs = getComputedStyle(els.reader);
    var pt = parseFloat(cs.paddingTop) || 0;
    var pb = parseFloat(cs.paddingBottom) || 0;
    var pl = parseFloat(cs.paddingLeft) || 0;
    var pr = parseFloat(cs.paddingRight) || 0;
    return {
      width: els.reader.clientWidth - pl - pr,
      height: els.reader.clientHeight - pt - pb
    };
  }

  function markerAt(offset) {
    var ms = state.parsed.markers;
    for (var i = 0; i < ms.length; i++) if (ms[i].offset === offset) return ms[i].num;
    return null;
  }

  function markerTagHtml(num) {
    return '<span class="pbreak" data-num="' + num + '">' +
      '<span class="pbreak-tag">纸书第 ' + num + ' 页</span></span>';
  }

  // Group char spans of one measured <p> into lines. Grouping uses the
  // browser's line-break positions (offsetTop equality); vertical line-box
  // coordinates are assigned separately from the computed line-height, because
  // an inline char span's offsetHeight is the glyph content box (~font size),
  // not the full line box (line-height 1.8 -> ~57.6px vs ~38-41px). Using the
  // span box for fit tests under-counts the last line's extent by the half
  // leading and can clip a filled screen by ~20px.
  function groupSpanLines(node, offsetBase) {
    var spans = node.querySelectorAll('.ch');
    var groups = [];
    var cur = null;
    for (var k = 0; k < spans.length; k++) {
      var sp = spans[k];
      var rawTop = sp.offsetTop;
      var off = offsetBase + k;
      if (!cur || cur.rawTop !== rawTop) {
        if (cur) groups.push(cur);
        cur = { rawTop: rawTop, start: off, end: off + 1 };
      } else {
        cur.end = off + 1;
      }
    }
    if (cur) groups.push(cur);
    return { groups: groups, spanCount: spans.length, elementCount: els.ribbon.querySelectorAll('*').length };
  }

  // True line-box records for a content paragraph: line j occupies
  // [j*lineH, (j+1)*lineH) relative to the paragraph border top.
  function lineBoxRecords(groups, lineH) {
    return groups.map(function (g, j) {
      return { start: g.start, end: g.end, lt: j * lineH, lb: (j + 1) * lineH };
    });
  }

  function computedLineH(node) {
    var lh = parseFloat(getComputedStyle(node).lineHeight);
    if (isFinite(lh) && lh > 0) return lh;
    return 1.8 * state.size; // CSS fallback matches reader.css
  }

  // Measure one content paragraph rendered alone in the ribbon (plus a zero
  // height sentinel so the real paragraph keeps its normal bottom margin and
  // is never matched by `.para:last-child { margin-bottom: 0 }`).
  function measureContentParagraph(pi, p, chars) {
    var html = '<p class="para" data-idx="' + pi + '">';
    for (var k = 0; k < chars.length; k++) {
      var globalOff = p.start + k;
      var num = markerAt(globalOff);
      if (num !== null) html += markerTagHtml(num);
      html += '<span class="ch">' + esc(chars[k]) + '</span>';
    }
    html += '</p><i class="measure-tail" aria-hidden="true"></i>';
    els.ribbon.innerHTML = html;
    void els.ribbon.offsetHeight; // force synchronous layout

    var node = els.ribbon.querySelector('p.para');
    var grouped = groupSpanLines(node, p.start);
    var cs = getComputedStyle(node);
    var lineH = computedLineH(node);
    var lines = lineBoxRecords(grouped.groups, lineH);
    var store = {
      blank: false,
      lines: lines,
      h: lines.length * lineH, // true block height (offsetHeight rounds this)
      gap: parseFloat(cs.marginBottom) || 0,
      len: chars.length,
      lineH: lineH
    };
    noteBuild({
      chars: chars.length,
      nodes: grouped.spanCount,
      elements: grouped.elementCount,
      offMin: p.start,
      offMax: p.start + chars.length
    });
    // Release every measurement node immediately; only JS line records survive.
    els.ribbon.innerHTML = '';
    return store;
  }

  function measureBlankParagraph(pi, p) {
    els.ribbon.innerHTML = '<p class="para blank" data-idx="' + pi + '"></p>' +
      '<i class="measure-tail" aria-hidden="true"></i>';
    void els.ribbon.offsetHeight;
    var node = els.ribbon.querySelector('p.para');
    var cs = getComputedStyle(node);
    var h = node.offsetHeight;
    var store = {
      blank: true,
      h: h,
      gap: parseFloat(cs.marginBottom) || 0,
      lines: [{ blank: true, start: p.start, end: p.start, lt: 0, lb: h }]
    };
    noteBuild({ chars: 0, nodes: 0, elements: els.ribbon.querySelectorAll('*').length,
      offMin: p.start, offMax: p.start });
    els.ribbon.innerHTML = '';
    return store;
  }

  /*
   * Defensive path for a single paragraph longer than NODE_CAP code points
   * (the shipped workload never hits this: paragraphs are <= 500 chars).
   *
   * The paragraph is measured in continuation-aware chunks of CHUNK_CHARS:
   * every chunk except the last discards its final (truncated) line and
   * resumes at that line's start. Merged line coordinates are re-stacked with
   * the measured line pitch so later assembly stays monotonic. Character
   * offsets (hence coverage and rendering) remain exact; only vertical metrics
   * of this out-of-contract paragraph use the restacked rhythm.
   */
  function measureLongParagraph(pi, p, chars) {
    var mergedGroups = [];
    var base = 0;
    var lineH = 1.8 * state.size;
    var gap = 0;
    var guard = 0;
    while (base < chars.length && guard++ < 4096) {
      var n = Math.min(CHUNK_CHARS, chars.length - base);
      var chunk = chars.slice(base, base + n);
      var isFirst = base === 0;
      var cls = 'para' + (isFirst ? '' : ' para-cont');
      var html = '<p class="' + cls + '" data-idx="' + pi + '">';
      for (var k = 0; k < chunk.length; k++) {
        var goff = p.start + base + k;
        var num = markerAt(goff);
        if (num !== null) html += markerTagHtml(num);
        html += '<span class="ch">' + esc(chunk[k]) + '</span>';
      }
      html += '</p><i class="measure-tail" aria-hidden="true"></i>';
      els.ribbon.innerHTML = html;
      void els.ribbon.offsetHeight;
      var node = els.ribbon.querySelector('p.para');
      var grouped = groupSpanLines(node, p.start + base);
      var cs = getComputedStyle(node);
      lineH = computedLineH(node);
      gap = parseFloat(cs.marginBottom) || gap;
      noteBuild({ chars: n, nodes: grouped.spanCount, elements: grouped.elementCount,
        offMin: p.start + base, offMax: p.start + base + n });
      els.ribbon.innerHTML = '';

      var isLastChunk = base + n >= chars.length;
      var keep = isLastChunk ? grouped.groups.length : Math.max(1, grouped.groups.length - 1);
      for (var li = 0; li < keep; li++) mergedGroups.push(grouped.groups[li]);
      if (isLastChunk) break;
      var discarded = grouped.groups[grouped.groups.length - 1];
      var nextBase = discarded.start - p.start;
      if (!(nextBase > base)) nextBase = base + 1; // always advance
      base = nextBase;
    }
    // Re-stack merged lines at the uniform true line-box pitch. Character
    // offsets (hence coverage and rendering) come from the measured breaks.
    var lines = lineBoxRecords(mergedGroups, lineH);
    var store = { blank: false, lines: lines, h: lines.length * lineH, gap: gap,
      len: chars.length, lineH: lineH, chunked: true };
    return store;
  }

  function measurePara(pi) {
    if (state.paraStore[pi]) return state.paraStore[pi];
    var p = state.parsed.paras[pi];
    var store;
    if (p.blank) {
      store = measureBlankParagraph(pi, p);
    } else {
      var chars = C.codePoints(p.text);
      if (chars.length <= NODE_CAP) store = measureContentParagraph(pi, p, chars);
      else store = measureLongParagraph(pi, p, chars);
    }
    state.paraStore[pi] = store;
    return store;
  }

  function firstContentParaIndex() {
    var ps = state.parsed.paras;
    for (var i = 0; i < ps.length; i++) if (!ps[i].blank) return i;
    return 0;
  }

  function makePage(included) {
    return {
      start: included[0].start,
      end: included[included.length - 1].end,
      lines: included.map(function (L) {
        return { para: L.para, line: L.line, blank: !!L.blank, start: L.start, end: L.end };
      })
    };
  }

  /*
   * Build one screen starting at the given line cursor { pi, li }
   * (pi = parsed.paras index, li = index inside that paragraph's store.lines).
   * Paragraphs are measured on demand; coordinates are assembled into a frame
   * where the cursor line's top is 0. Greedy filling against the real content
   * height reproduces C.paginate()'s boundary rule exactly (coordinate deltas
   * are translation-invariant; see the equivalence check in the bench).
   */
  function buildForwardScreen(cursor) {
    var H = state.box.height;
    var run = [];
    var paraY = 0;
    var frameReady = false;

    function appendParagraph(pi, firstLi) {
      var store = measurePara(pi);
      if (!frameReady) {
        paraY = -store.lines[firstLi].lt; // cursor line top becomes frame 0
        frameReady = true;
      }
      for (var li = firstLi; li < store.lines.length; li++) {
        var L = store.lines[li];
        run.push({
          para: pi, line: li, blank: !!L.blank,
          start: L.start, end: L.end,
          top: paraY + L.lt, bottom: paraY + L.lb
        });
      }
      paraY += store.h + store.gap; // advance to the next paragraph border top
    }

    appendParagraph(cursor.pi, cursor.li);
    var k = 0; // last included run-line index
    for (;;) {
      var nextIdx = k + 1;
      if (nextIdx >= run.length) {
        var lastRef = run[run.length - 1];
        var lastStore = state.paraStore[lastRef.para];
        var exhaustedPara = lastRef.line >= lastStore.lines.length - 1;
        var nextPi = lastRef.para + 1;
        if (exhaustedPara && nextPi < state.parsed.paras.length) {
          appendParagraph(nextPi, 0);
          continue;
        }
        break; // reached EOF
      }
      var cand = run[nextIdx];
      if (cand.bottom - run[0].top <= H) k = nextIdx;
      else break; // candidate line wraps to the next screen
    }
    return makePage(run.slice(0, k + 1));
  }

  // Cursor of the line immediately after a committed page's last included line.
  function cursorAfterPage(page) {
    var last = page.lines[page.lines.length - 1];
    var store = state.paraStore[last.para];
    if (last.line < store.lines.length - 1) return { pi: last.para, li: last.line + 1 };
    var pi = last.para + 1;
    if (pi < state.parsed.paras.length) return { pi: pi, li: 0 };
    return null;
  }

  function buildNextPage(page) {
    var c = cursorAfterPage(page);
    return c ? buildForwardScreen(c) : null;
  }

  /*
   * Build the screen immediately before `page` (whose first line is the anchor
   * A). Lines are collected backwards, measuring neighboring paragraphs only
   * until the backward-greedy boundary is found. Coordinates use a frame where
   * A's top is 0; the returned screen ends exactly at A's offset, so the
   * ledger stays contiguous with no overlap/gap.
   */
  function buildPreviousPage(page) {
    var H = state.box.height;
    var anchor = page.lines[0];
    var anchorStore = measurePara(anchor.para);
    var py = -anchorStore.lines[anchor.line].lt; // PY(anchor paragraph) in anchor-top=0 frame
    var curPi = anchor.para;
    var curLi = anchor.line - 1;

    function nextEarlierLine() {
      if (curLi >= 0) {
        var st = measurePara(curPi);
        var L = st.lines[curLi];
        var rec = { para: curPi, line: curLi, blank: !!L.blank, start: L.start, end: L.end,
          top: py + L.lt, bottom: py + L.lb };
        curLi--;
        return rec;
      }
      curPi--;
      if (curPi < 0) return null;
      var pst = measurePara(curPi);
      py -= pst.h + pst.gap; // PY(prev) = PY(cur) - h(prev) - gap(prev)
      curLi = pst.lines.length - 1;
      var L2 = pst.lines[curLi];
      var rec2 = { para: curPi, line: curLi, blank: !!L2.blank, start: L2.start, end: L2.end,
        top: py + L2.lt, bottom: py + L2.lb };
      curLi--;
      return rec2;
    }

    var e = nextEarlierLine(); // last line of the previous screen (nearest before anchor)
    if (!e) return null;
    var rev = [e];
    for (;;) {
      var r = nextEarlierLine();
      if (!r) break;
      if (e.bottom - r.top <= H) rev.push(r);
      else break; // this earlier line would not fit; boundary sits before it
    }
    var fwd = rev.slice().reverse();
    return makePage(fwd);
  }

  // Screen that starts at (or contains the line containing) global offset.
  // Marker offsets are paragraph first chars, so the screen begins exactly at
  // the printed page's first character.
  function buildScreenAtOffset(offset) {
    if (offset >= state.parsed.length) return buildLastScreen();
    var pi = C.findParaAtOffset(state.parsed.paras, offset);
    if (pi < 0) return null;
    var store = measurePara(pi);
    var li = 0;
    for (var i = 0; i < store.lines.length; i++) {
      var L = store.lines[i];
      if (!L.blank && L.start <= offset && offset < L.end) { li = i; break; }
      if (offset === L.start) { li = i; break; }
    }
    return buildForwardScreen({ pi: pi, li: li });
  }

  // Explicit End / trailing-marker jump: walk forward to the final screen.
  // Every paragraph is still measured one at a time (node cap holds).
  function buildLastScreen() {
    var page = buildForwardScreen({ pi: firstContentParaIndex(), li: 0 });
    for (var guard = 0; guard < 100000; guard++) {
      var c = cursorAfterPage(page);
      if (!c) return page;
      page = buildForwardScreen(c);
    }
    return page;
  }

  /* ---------------- rendering ---------------- */

  function currentPage() {
    return state.pages[state.index];
  }

  function render() {
    var parsed = state.parsed;
    if (!parsed || !state.pages.length) {
      els.page.innerHTML = '<div class="empty">粘贴按纸书页号分段的文本后开始阅读</div>';
      updateChrome();
      return;
    }
    var page = currentPage();
    state.anchor = page.start;

    var byPara = new Map();
    page.lines.forEach(function (L) {
      if (!byPara.has(L.para)) byPara.set(L.para, []);
      byPara.get(L.para).push(L);
    });

    var html = '';
    byPara.forEach(function (ls) {
      var paraIdx = ls[0].para;
      var para = parsed.paras[paraIdx];
      if (para.blank) {
        html += '<p class="para blank"></p>';
        return;
      }
      var startOff = ls[0].start;
      var endOff = ls[ls.length - 1].end;
      var chars = C.codePoints(para.text);
      var localStart = startOff - para.start;
      var localEnd = endOff - para.start;
      // A slice that does not begin at the paragraph's first char is a
      // continuation: it must not receive the first-line text indent.
      var cont = startOff !== para.start ? ' para-cont' : '';
      html += '<p class="para' + cont + '">';
      for (var o = localStart; o < localEnd; o++) {
        var globalOff = para.start + o;
        var num = markerAt(globalOff);
        if (num !== null && globalOff < page.end) {
          var flash = state.flashNum === num ? ' flash' : '';
          html += '<span class="pbreak' + flash + '" data-num="' + num +
            '" title="纸书第 ' + num + ' 页开始"><span class="pbreak-tag">纸书第 ' + num + ' 页</span></span>';
        }
        html += '<span class="ch">' + esc(chars[o]) + '</span>';
      }
      html += '</p>';
    });

    // trailing marker bound to EOF: show the 文末 tag on the final screen
    if (page.end === parsed.length) {
      var tail = markerAt(parsed.length);
      if (tail !== null) {
        html += '<span class="pbreak"><span class="pbreak-tag">纸书第 ' + tail + ' 页（文末）</span></span>';
      }
    }

    els.page.innerHTML = html;
    updateChrome();
    updateStatsLine();
    try { localStorage.setItem(LS_ANCHOR, String(state.anchor)); } catch (e) {}
  }

  function updateChrome() {
    var n = state.pages.length;
    if (!n) {
      els.pos.textContent = '未载入文本';
      els.pos.title = '';
      els.printedInfo.textContent = '';
      els.btnPrev.disabled = true;
      els.btnNext.disabled = true;
      return;
    }
    var page = currentPage();
    var chainStart = state.pages[0].start;
    var chainEnd = state.pages[n - 1].end;
    var complete = chainStart === 0 && chainEnd === state.parsed.length;
    var pct = state.parsed.length ? Math.min(100, page.start / state.parsed.length * 100) : 0;
    if (complete) {
      els.pos.textContent = '屏幕页 ' + (state.index + 1) + ' / ' + n +
        '｜字 ' + page.start + '–' + page.end;
      els.pos.title = '已测到全文末尾，共 ' + n + ' 屏';
    } else {
      // Total screen count is not known yet: show the concrete position.
      els.pos.textContent = '当前屏 ' + (state.index + 1) +
        '｜字 ' + page.start + '–' + page.end +
        '｜' + pct.toFixed(1) + '%';
      els.pos.title = '总屏数尚未算出（按需分页）；全文 ' + state.parsed.length +
        ' 字，本链已载 ' + n + ' 屏。翻到文末后显示总屏数。';
    }
    var nums = C.printedPagesOnScreen(state.parsed.markers, page.start, page.end);
    els.printedInfo.textContent = nums.length ? '本屏含纸书页：' + nums.join('、') : '';
    els.btnPrev.disabled = state.index === 0 && chainStart === 0;
    els.btnNext.disabled = state.index === n - 1 && chainEnd === state.parsed.length;
  }

  function updateStatsLine() {
    if (!els.measureStats) return;
    els.measureStats.textContent = '按需测量：' + stats.paragraphs + ' 段 / ' +
      stats.charsMeasured + ' 字｜测量层峰值 ' + stats.peakNodes + ' 字符节点（上限 ' + NODE_CAP + '）';
    els.measureStats.title = '每次只把眼前一屏所需的邻近段落放进测量层，测完即释放节点；' +
      '累计构建 ' + stats.builds + ' 次，节点上限违规 ' + stats.capViolations + ' 次。';
  }

  /* ---------------- navigation / actions ---------------- */

  function go(delta) {
    if (!state.parsed || !state.pages.length) return;
    var ni = state.index + delta;
    if (ni >= 0 && ni < state.pages.length) {
      state.index = ni;
      state.anchor = state.pages[ni].start;
      render();
      return;
    }
    if (delta === 1 && state.index === state.pages.length - 1) {
      startAction('next');
      var np = buildNextPage(state.pages[state.index]);
      endAction();
      if (!np) return; // already at EOF
      state.pages.push(np);
      state.index = state.pages.length - 1;
      state.anchor = np.start;
      render();
    } else if (delta === -1 && state.index === 0) {
      startAction('prev');
      var pp = buildPreviousPage(state.pages[0]);
      endAction();
      if (!pp) return; // already at offset 0
      state.pages.unshift(pp);
      state.index = 0;
      state.anchor = pp.start;
      render();
    }
  }

  function jumpToPrintedPage(num) {
    if (!state.parsed) { toast('请先粘贴文本'); return; }
    var n = parseInt(num, 10);
    if (!isFinite(n) || n <= 0) {
      toast('请输入有效的纸书页号，留在原处');
      return;
    }
    var offset = C.findMarkerOffset(state.parsed.markers, n);
    if (offset < 0) {
      toast('找不到纸书第 ' + num + ' 页，留在原处');
      return; // ledger and position untouched
    }
    startAction('jump:p' + n);
    var screen = buildScreenAtOffset(offset);
    var ev = endAction();
    if (!screen) {
      toast('找不到纸书第 ' + num + ' 页，留在原处');
      return;
    }
    if (ev) ev.targetOffset = offset;
    // A jump re-anchors the ledger at the marker's first character; the user
    // can still expand forward/backward from this screen on demand.
    state.pages = [screen];
    state.index = 0;
    state.anchor = screen.start;
    state.flashNum = n;
    render();
    toast('已跳到纸书第 ' + num + ' 页首字');
    setTimeout(function () {
      state.flashNum = null;
      var tag = els.page.querySelector('.pbreak.flash');
      if (tag) tag.classList.remove('flash');
    }, 2000);
  }

  function setSize(px) {
    state.size = Math.max(14, Math.min(96, Math.round(px)));
    els.reader.style.setProperty('--reader-font', state.size + 'px');
    try { localStorage.setItem(LS_SIZE, String(state.size)); } catch (e) {}
    scheduleRelayout(); // keeps current screen's first char inside the new screen
  }

  function loadText(text) {
    var parsed = C.parseInput(text);
    if (!parsed.paras.length) {
      toast('没有可显示的正文');
      return false;
    }
    state.parsed = parsed;
    state.paraStore = [];
    state.pages = [];
    state.index = 0;
    state.anchor = 0;
    state.flashNum = null;
    state.layoutKey = '';
    try { localStorage.setItem(LS_TEXT, text); } catch (e) {}
    relayout({ target: 0, action: 'open', force: true });
    return true;
  }

  /* ---------------- (re)layout ---------------- */

  function relayout(opts) {
    opts = opts || {};
    if (!state.parsed || !state.parsed.paras.length) return;
    var gen = ++state.seq;
    var box = contentBox();
    // #page is the actual clipped screen box (height:100% of the reader's
    // content box); its clientHeight is the exact fit height for rendering.
    if (els.page && els.page.clientHeight > 0) box.height = els.page.clientHeight;
    if (box.height <= 0 || box.width <= 0) return;
    state.box = box;
    var key = state.size + 'x' + Math.round(box.width) + 'x' + Math.round(box.height);
    if (!opts.force && state.layoutKey === key && state.pages.length) {
      render(); // identical layout: cached ledger stays valid
      return;
    }
    state.layoutKey = key;
    // Font / box metrics changed: every measured geometry record is stale.
    state.paraStore = [];

    var target = opts.target !== undefined ? opts.target : state.anchor;
    startAction(opts.action || 'reflow');
    var screen = target <= 0
      ? buildForwardScreen({ pi: firstContentParaIndex(), li: 0 })
      : buildScreenAtOffset(target);
    endAction();
    if (gen !== state.seq) return; // superseded (no async work today, guard kept)
    if (!screen) return;

    state.pages = [screen];
    state.index = 0;
    state.anchor = screen.start;
    render();
  }

  var relayoutQueued = false;
  function scheduleRelayout() {
    if (relayoutQueued) return;
    relayoutQueued = true;
    requestAnimationFrame(function () {
      relayoutQueued = false;
      relayout({ action: 'reflow' }); // preserve state.anchor (current screen start)
    });
  }

  function goHome() {
    if (!state.parsed) return;
    state.anchor = 0;
    relayout({ target: 0, action: 'home', force: true });
  }

  function goEnd() {
    if (!state.parsed) return;
    startAction('end');
    var screen = buildLastScreen();
    endAction();
    state.pages = [screen];
    state.index = 0;
    state.anchor = screen.start;
    render();
  }

  /* ---------------- boot ---------------- */

  function init() {
    els.reader = $('reader');
    els.page = $('page');
    els.ribbon = $('ribbon');
    els.toast = $('toast');
    els.pos = $('pos');
    els.printedInfo = $('printedInfo');
    els.btnPrev = $('btnPrev');
    els.btnNext = $('btnNext');
    els.measureStats = $('measureStats');

    $('btnPrev').addEventListener('click', function () { go(-1); });
    $('btnNext').addEventListener('click', function () { go(1); });

    $('btnJump').addEventListener('click', function () {
      jumpToPrintedPage($('jumpInput').value);
    });
    $('jumpInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') jumpToPrintedPage(this.value);
    });

    $('btnFontMinus').addEventListener('click', function () { setSize(state.size - 2); });
    $('btnFontPlus').addEventListener('click', function () { setSize(state.size + 2); });

    var panel = $('inputPanel');
    $('btnToggleInput').addEventListener('click', function () {
      panel.classList.toggle('open');
    });
    $('btnLoad').addEventListener('click', function () {
      if (loadText($('sourceText').value)) panel.classList.remove('open');
    });
    $('btnSample').addEventListener('click', function () {
      fetch('/api/sample').then(function (r) { return r.text(); }).then(function (t) {
        $('sourceText').value = t;
        if (loadText(t)) panel.classList.remove('open');
      });
    });
    $('btnLongSample').addEventListener('click', function () {
      fetch('/api/long-sample').then(function (r) { return r.text(); }).then(function (t) {
        $('sourceText').value = t;
        if (loadText(t)) panel.classList.remove('open');
        toast('已载入十万字长稿：只测首屏所需段落');
      }).catch(function () { toast('长稿载入失败'); });
    });

    document.addEventListener('keydown', function (e) {
      if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); go(-1); }
      else if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') {
        e.preventDefault(); go(1);
      } else if (e.key === 'Home') { e.preventDefault(); goHome(); }
      else if (e.key === 'End') { e.preventDefault(); goEnd(); }
    });

    var ro = new ResizeObserver(function () { scheduleRelayout(); });
    ro.observe(els.reader);

    // restore preferences / text
    try {
      var savedSize = parseInt(localStorage.getItem(LS_SIZE) || '', 10);
      if (savedSize) setSize(savedSize);
      var savedText = localStorage.getItem(LS_TEXT);
      if (savedText) {
        $('sourceText').value = savedText;
        var parsed = C.parseInput(savedText);
        if (parsed.paras.length) {
          state.parsed = parsed;
          state.size = state.size || 32;
          var savedAnchor = Math.min(parseInt(localStorage.getItem(LS_ANCHOR) || '0', 10) || 0, parsed.length);
          relayout({ target: savedAnchor, action: 'restore', force: true });
        }
      } else {
        updateChrome();
        updateStatsLine();
      }
    } catch (e) {
      updateChrome();
      updateStatsLine();
    }

    // exposed for end-to-end / benchmark scripts
    window.__reader = {
      state: state,
      stats: stats,
      NODE_CAP: NODE_CAP,
      loadText: loadText,
      jump: jumpToPrintedPage,
      go: go,
      goHome: goHome,
      goEnd: goEnd,
      setSize: setSize,
      relayout: function () { relayout({ force: true, action: 'manual' }); },
      ribbonCharNodes: function () { return els.ribbon.querySelectorAll('.ch').length; },
      ribbonElementCount: function () { return els.ribbon.querySelectorAll('*').length; },
      core: C
    };
  }

  document.addEventListener('DOMContentLoaded', init);
})();
