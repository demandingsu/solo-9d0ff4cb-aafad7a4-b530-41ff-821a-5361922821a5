/*
 * reader core: pure functions, no DOM access.
 * Works in the browser (window.ReaderCore) and in Node (module.exports).
 */
(function (root) {
  'use strict';

  // A printed-page marker is a line containing only one of:
  //   【p12】 【12】  [p12] [12] [page 12]  第12页  p12 / P12 / page12
  var MARKER_RE =
    /^(?:【\s*(?:p|page)?\s*(\d+)\s*】|\[\s*(?:p|page)?\s*(\d+)\s*\]|第\s*(\d+)\s*页|(?:p|page)\s*(\d+))$/i;

  function isMarkerLine(line) {
    return MARKER_RE.test(line.trim());
  }

  function markerNumber(line) {
    var m = line.trim().match(MARKER_RE);
    if (!m) return null;
    for (var i = 1; i < m.length; i++) {
      if (m[i] !== undefined) return parseInt(m[i], 10);
    }
    return null;
  }

  // Count code points (emoji / surrogate-pair safe).
  function codePoints(s) {
    return Array.from(s);
  }

  /*
   * Parse pasted plain text.
   *
   * Returns:
   *   paras:   [{ text, start, blank }]  start = global char offset
   *   markers: [{ num, offset }]         offset = first char of that printed page
   *   length:  total visible char count
   *
   * Marker lines themselves are not visible characters. A marker attaches to
   * the first content character following it; a trailing marker attaches to
   * EOF (offset == length).
   */
  function parseInput(text) {
    var norm = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    var rawLines = norm.split('\n');

    var paras = [];
    var markers = [];
    var offset = 0;
    var pending = null;

    function pushMarker(num, at) {
      // keep markers sorted; same offset: later marker wins
      for (var k = markers.length - 1; k >= 0; k--) {
        if (markers[k].offset === at) markers.splice(k, 1);
        else break;
      }
      markers.push({ num: num, offset: at });
    }

    for (var li = 0; li < rawLines.length; li++) {
      var line = rawLines[li];
      var trimmed = line.trim();

      if (trimmed === '') {
        if (pending !== null) {
          pushMarker(pending, offset);
          pending = null;
        }
        paras.push({ text: '', start: offset, blank: true });
        continue;
      }

      var num = markerNumber(line);
      if (num !== null) {
        pending = num; // attaches to next content
        continue;
      }

      if (pending !== null) {
        pushMarker(pending, offset);
        pending = null;
      }
      var clean = line.replace(/\s+$/, ''); // keep leading indentation, drop trailing ws
      paras.push({ text: clean, start: offset, blank: false });
      offset += codePoints(clean).length;
    }
    if (pending !== null) pushMarker(pending, offset);

    // collapse runs of blank paragraphs, drop leading/trailing blanks
    var compact = [];
    for (var pi = 0; pi < paras.length; pi++) {
      var p = paras[pi];
      if (p.blank) {
        var prev = compact.length ? compact[compact.length - 1] : null;
        if (!prev || prev.blank) continue;
        compact.push(p);
      } else {
        compact.push(p);
      }
    }
    if (compact.length && compact[compact.length - 1].blank) compact.pop();

    return {
      paras: compact,
      markers: markers,
      length: offset
    };
  }

  /*
   * Greedy forward pagination over measured lines.
   *
   * lines: [{ start, end, top, bottom, blank }]
   *   start/end are global char offsets (end exclusive, equal for blank lines)
   *   top/bottom are measured ribbon coordinates (px), strictly increasing
   * pageHeight: content box height in px
   *
   * Returns pages: [{ start, end, top, bottom }].
   * Deterministic: same lines + same height always give the same pages, so
   * forward/back navigation is an exact inverse and round trips reproduce
   * the same page text.
   */
  function paginate(lines, pageHeight) {
    var pages = [];
    var i = 0;
    var H = Number(pageHeight) || 0;
    while (i < lines.length) {
      var first = lines[i];
      var j = i;
      // always keep at least the first line, even if it is taller than the box
      while (
        j + 1 < lines.length &&
        lines[j + 1].bottom - first.top <= H
      ) {
        j++;
      }
      pages.push({
        start: first.start,
        end: lines[j].end,
        top: first.top,
        bottom: lines[j].bottom
      });
      i = j + 1;
    }
    return pages;
  }

  // Index of the page containing offset. Offset exactly on a page start opens
  // that page; offset == length opens the final page.
  function findPageForOffset(pages, offset) {
    if (!pages.length) return -1;
    var lo = 0;
    var hi = pages.length - 1;
    if (offset <= pages[0].start) return 0;
    if (offset >= pages[pages.length - 1].end) return pages.length - 1;
    while (lo < hi) {
      var mid = (lo + hi + 1) >> 1;
      if (pages[mid].start <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  function findMarkerOffset(markers, num) {
    var n = parseInt(num, 10);
    if (!isFinite(n)) return -1;
    for (var i = 0; i < markers.length; i++) {
      if (markers[i].num === n) return markers[i].offset;
    }
    return -1;
  }

  // Printed page numbers visible on screen page [start, end).
  // A marker at offset == start belongs to this page (its content starts here).
  function printedPagesOnScreen(markers, start, end) {
    var nums = [];
    for (var i = 0; i < markers.length; i++) {
      var o = markers[i].offset;
      if (o >= start && o <= end) nums.push(markers[i].num);
    }
    return nums;
  }

  /*
   * Lazy pagination support.
   *
   * The reader measures paragraphs one (small) batch at a time and keeps the
   * line records in JS; the hidden ribbon never holds the whole manuscript.
   * These helpers are pure and operate on the already-measured line records.
   */

  // Index into parsed.paras of the non-blank paragraph that owns `offset`.
  // Marker offsets are always a content paragraph's first char; offset ==
  // parsed.length (trailing marker at EOF) maps to the last content paragraph.
  // Returns -1 when there is no content paragraph.
  function findParaAtOffset(paras, offset) {
    var contentIdx = [];
    for (var i = 0; i < paras.length; i++) {
      if (!paras[i].blank) contentIdx.push(i);
    }
    if (!contentIdx.length) return -1;
    if (offset >= paras[contentIdx[contentIdx.length - 1]].start +
        codePoints(paras[contentIdx[contentIdx.length - 1]].text).length) {
      return contentIdx[contentIdx.length - 1];
    }
    var hit = -1;
    for (var k = 0; k < contentIdx.length; k++) {
      var pi = contentIdx[k];
      var p = paras[pi];
      var end = p.start + codePoints(p.text).length;
      if (offset >= p.start && offset < end) return pi;
      if (offset === p.start) hit = pi;
    }
    return hit >= 0 ? hit : contentIdx[0];
  }

  /*
   * Backward greedy screen: given ordered measured lines with monotonic
   * top/bottom coordinates and `lastIdx` = the last line that may belong to
   * the previous screen (the line immediately before the next screen's first
   * line), walk backwards while the whole run still fits in pageHeight.
   *
   * This is the mirror of paginate() and is what lazy "previous screen" uses
   * when a jump landed mid-book. The first line is always kept (a line taller
   * than the box still gets its own screen).
   *
   * Returns { start, end, firstIdx, lastIdx } over the input line array.
   */
  function paginateBackward(lines, lastIdx, pageHeight) {
    var H = Number(pageHeight) || 0;
    if (!lines.length) return null;
    var e = Math.max(0, Math.min(lastIdx, lines.length - 1));
    var s = e;
    while (s - 1 >= 0 && lines[e].bottom - lines[s - 1].top <= H) {
      s--;
    }
    return {
      start: lines[s].start,
      end: lines[e].end,
      firstIdx: s,
      lastIdx: e
    };
  }

  var api = {
    MARKER_RE: MARKER_RE,
    isMarkerLine: isMarkerLine,
    markerNumber: markerNumber,
    parseInput: parseInput,
    paginate: paginate,
    paginateBackward: paginateBackward,
    findPageForOffset: findPageForOffset,
    findMarkerOffset: findMarkerOffset,
    findParaAtOffset: findParaAtOffset,
    printedPagesOnScreen: printedPagesOnScreen,
    codePoints: codePoints
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.ReaderCore = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
