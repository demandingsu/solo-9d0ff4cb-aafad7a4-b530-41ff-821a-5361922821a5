/* reader DOM layer: measure, paginate against the real reading box, render. */
(function () {
  'use strict';

  var C = window.ReaderCore;

  var LS_TEXT = 'bigreader.text.v1';
  var LS_SIZE = 'bigreader.size.v1';
  var LS_ANCHOR = 'bigreader.anchor.v1';

  var state = {
    parsed: null,      // { paras, markers, length }
    lines: [],         // measured lines
    pages: [],         // pagination result for current layout
    index: 0,          // current screen page index
    anchor: 0,         // first visible char offset; survives reflow
    size: 32,
    flashNum: null,    // printed page number whose break marker should flash
    seq: 0             // reflow generation guard
  };

  var els = {};

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function toast(msg) {
    var t = els.toast;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { t.classList.remove('show'); }, 1800);
  }

  /* ---------- hidden ribbon: full text laid out with the real reading typography ---------- */

  function buildRibbon() {
    var p = state.parsed;
    var parts = [];
    for (var i = 0; i < p.paras.length; i++) {
      var para = p.paras[i];
      if (para.blank) {
        parts.push('<p class="para blank" data-idx="' + i + '"></p>');
        continue;
      }
      var chars = C.codePoints(para.text);
      var html = '<p class="para" data-idx="' + i + '">';
      for (var k = 0; k < chars.length; k++) {
        html += '<span class="ch">' + esc(chars[k]) + '</span>';
      }
      html += '</p>';
      parts.push(html);
    }
    els.ribbon.innerHTML = parts.join('');
  }

  // Measure the ribbon and turn it into ordered lines with global char offsets.
  function measureLines() {
    var p = state.parsed;
    var lines = [];
    var paraEls = els.ribbon.querySelectorAll('p.para');
    for (var i = 0; i < paraEls.length; i++) {
      var node = paraEls[i];
      var para = p.paras[i];
      if (para.blank) {
        lines.push({
          para: i, blank: true,
          start: para.start, end: para.start,
          top: node.offsetTop, bottom: node.offsetTop + node.offsetHeight
        });
        continue;
      }
      var spans = node.querySelectorAll('.ch');
      var cur = null;
      for (var k = 0; k < spans.length; k++) {
        var sp = spans[k];
        var top = sp.offsetTop;
        var off = para.start + k;
        if (!cur || cur.top !== top) {
          if (cur) lines.push(cur);
          cur = {
            para: i, blank: false, top: top,
            bottom: top + sp.offsetHeight,
            start: off, end: off + 1
          };
        } else {
          cur.end = off + 1;
        }
      }
      if (cur) lines.push(cur);
    }
    // sanity: offsets must cover every visible character once, in order
    var last = -1;
    for (var li = 0; li < lines.length; li++) {
      var L = lines[li];
      if (!L.blank) {
        if (L.start !== last && last !== -1) {
          // blank lines sit between content lines; only strict regressions fail
          if (L.start < last) throw new Error('line order corrupted at ' + L.start);
        }
        last = L.end;
      }
    }
    return lines;
  }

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

  /* ---------- (re)layout ---------- */

  function relayout(preserveAnchor) {
    if (!state.parsed || !state.parsed.paras.length) return;
    var gen = ++state.seq;
    buildRibbon();
    // force layout synchronously so measurements are final
    void els.ribbon.offsetHeight;
    var lines = measureLines();
    var box = contentBox();
    if (box.height <= 0 || box.width <= 0) return;
    var pages = C.paginate(lines, box.height);
    if (gen !== state.seq) return; // a newer relayout superseded this one

    state.lines = lines;
    state.pages = pages;

    // The anchor (last page's first char) may now sit mid-line after reflow.
    // Open the page containing it, then realign the anchor to that page's
    // first char so subsequent reflows keep starting from the same screen page.
    var target = preserveAnchor ? state.anchor : 0;
    var idx = C.findPageForOffset(pages, target);
    if (idx < 0) idx = 0;
    state.index = idx;
    state.anchor = pages[idx].start;
    render();
  }

  var relayoutQueued = false;
  function scheduleRelayout() {
    if (relayoutQueued) return;
    relayoutQueued = true;
    requestAnimationFrame(function () {
      relayoutQueued = false;
      relayout(true);
    });
  }

  /* ---------- render the current screen page as a top-aligned slice ---------- */

  function linesOfPage(pageIdx) {
    var page = state.pages[pageIdx];
    var out = [];
    for (var i = 0; i < state.lines.length; i++) {
      var L = state.lines[i];
      if (L.blank) {
        if (L.top >= page.top && L.bottom <= page.bottom) out.push(L);
      } else if (L.start >= page.start && L.end <= page.end) {
        out.push(L);
      }
      if (!L.blank && L.start >= page.end) break;
    }
    return out;
  }

  function markerAt(offset) {
    var ms = state.parsed.markers;
    for (var i = 0; i < ms.length; i++) if (ms[i].offset === offset) return ms[i].num;
    return null;
  }

  function render() {
    var parsed = state.parsed;
    if (!parsed || !state.pages.length) {
      els.page.innerHTML = '<div class="empty">粘贴按纸书页号分段的文本后开始阅读</div>';
      updateChrome();
      return;
    }
    var page = state.pages[state.index];
    var isLast = state.index === state.pages.length - 1;
    var pageLines = linesOfPage(state.index);

    // group lines per paragraph
    var byPara = new Map();
    pageLines.forEach(function (L) {
      if (!byPara.has(L.para)) byPara.set(L.para, []);
      byPara.get(L.para).push(L);
    });

    var html = '';
    var paras = parsed.paras;
    byPara.forEach(function (ls, paraIdx) {
      var para = paras[paraIdx];
      if (para.blank) {
        html += '<p class="para blank"></p>';
        return;
      }
      var startOff = ls[0].start;
      var endOff = ls[ls.length - 1].end;
      var chars = C.codePoints(para.text);
      var localStart = startOff - para.start;
      var localEnd = endOff - para.start;
      html += '<p class="para">';
      for (var o = localStart; o < localEnd; o++) {
        var globalOff = para.start + o;
        var num = markerAt(globalOff);
        if (num !== null && (globalOff < page.end || (isLast && globalOff === page.end))) {
          var flash = state.flashNum === num ? ' flash' : '';
          html += '<span class="pbreak' + flash + '" data-num="' + num + '" title="纸书第 ' + num + ' 页开始">' +
            '<span class="pbreak-tag">纸书第 ' + num + ' 页</span></span>';
        }
        html += '<span class="ch">' + esc(chars[o]) + '</span>';
      }
      html += '</p>';
    });

    // marker trailing at EOF on the last page
    if (isLast) {
      var tail = markerAt(parsed.length);
      if (tail !== null) {
        html += '<span class="pbreak"><span class="pbreak-tag">纸书第 ' + tail + ' 页（文末）</span></span>';
      }
    }

    els.page.innerHTML = html;
    updateChrome();
    try { localStorage.setItem(LS_ANCHOR, String(state.anchor)); } catch (e) {}
  }

  function updateChrome() {
    var n = state.pages.length;
    if (!n) {
      els.pos.textContent = '未载入文本';
      els.printedInfo.textContent = '';
      els.btnPrev.disabled = true;
      els.btnNext.disabled = true;
      return;
    }
    var page = state.pages[state.index];
    els.pos.textContent = '屏幕页 ' + (state.index + 1) + ' / ' + n +
      '（字 ' + page.start + '–' + page.end + '）';
    var nums = C.printedPagesOnScreen(state.parsed.markers, page.start, page.end);
    els.printedInfo.textContent = nums.length ? '本屏含纸书页：' + nums.join('、') : '';
    els.btnPrev.disabled = state.index === 0;
    els.btnNext.disabled = state.index === state.pages.length - 1;
  }

  /* ---------- navigation ---------- */

  function go(delta) {
    var ni = state.index + delta;
    if (ni < 0 || ni >= state.pages.length) return;
    state.index = ni;
    state.anchor = state.pages[ni].start;
    render();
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
      return;
    }
    // layout already exists: open the page containing that first character
    var idx = C.findPageForOffset(state.pages, offset);
    state.index = idx;
    state.anchor = state.pages[idx].start;
    state.flashNum = n; // render() highlights exactly this printed-page marker
    render();
    setTimeout(function () {
      state.flashNum = null;
      var tag = els.page.querySelector('.pbreak.flash');
      if (tag) tag.classList.remove('flash');
    }, 2000);
    toast('已跳到纸书第 ' + num + ' 页首字');
  }

  function setSize(px) {
    state.size = Math.max(14, Math.min(96, Math.round(px)));
    els.reader.style.setProperty('--reader-font', state.size + 'px');
    try { localStorage.setItem(LS_SIZE, String(state.size)); } catch (e) {}
    scheduleRelayout(); // keeps state.anchor: current page's first char stays on screen
  }

  function loadText(text) {
    var parsed = C.parseInput(text);
    if (!parsed.paras.length) {
      toast('没有可显示的正文');
      return false;
    }
    state.parsed = parsed;
    state.anchor = 0;
    state.index = 0;
    try { localStorage.setItem(LS_TEXT, text); } catch (e) {}
    relayout(false);
    return true;
  }

  /* ---------- boot ---------- */

  function init() {
    els.reader = $('reader');
    els.page = $('page');
    els.ribbon = $('ribbon');
    els.toast = $('toast');
    els.pos = $('pos');
    els.printedInfo = $('printedInfo');
    els.btnPrev = $('btnPrev');
    els.btnNext = $('btnNext');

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

    document.addEventListener('keydown', function (e) {
      if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); go(-1); }
      else if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') {
        e.preventDefault(); go(1);
      } else if (e.key === 'Home') { e.preventDefault(); state.index = 0; state.anchor = state.pages[0].start; render(); }
      else if (e.key === 'End') {
        e.preventDefault();
        state.index = state.pages.length - 1;
        state.anchor = state.pages[state.index].start; render();
      }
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
          state.anchor = Math.min(parseInt(localStorage.getItem(LS_ANCHOR) || '0', 10) || 0, parsed.length);
          relayout(true);
        }
      } else {
        updateChrome();
      }
    } catch (e) {
      updateChrome();
    }

    // expose for end-to-end tests
    window.__reader = {
      state: state,
      loadText: loadText,
      jump: jumpToPrintedPage,
      go: go,
      setSize: setSize,
      relayout: function () { relayout(true); },
      core: C
    };
  }

  document.addEventListener('DOMContentLoaded', init);
})();
