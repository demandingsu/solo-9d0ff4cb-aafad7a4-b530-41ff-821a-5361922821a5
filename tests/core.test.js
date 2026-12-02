/* Node unit tests for the pure pagination/parsing core. Run: node tests/core.test.js */
'use strict';

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const C = require(path.join(__dirname, '..', 'app', 'static', 'js', 'core.js'));

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('  ok - ' + name);
}

/* ---------- parser ---------- */

test('recognizes all printed-page marker styles', () => {
  ['【p12】', '【12】', '[p12]', '[12]', '[page 12]', '第12页', 'p12', 'P 12', ' Page 12 ']
    .forEach((line) => assert.strictEqual(C.isMarkerLine(line), true, line));
  assert.strictEqual(C.markerNumber('【p12】'), 12);
  assert.strictEqual(C.markerNumber('第4页'), 4);
  assert.strictEqual(C.isMarkerLine('正文里提到【p12】不算标记'), false);
  assert.strictEqual(C.isMarkerLine('p12abc'), false);
});

test('parseInput: markers attach to first content char and paras carry global offsets', () => {
  const text = '【p1】\n第一段\n\n【p2】\n第二段ab';
  const r = C.parseInput(text);
  assert.deepStrictEqual(r.markers, [{ num: 1, offset: 0 }, { num: 2, offset: 3 }]);
  assert.strictEqual(r.length, 8); // 第一段(3) + 第二段ab(5)
  assert.strictEqual(r.paras[0].text, '第一段');
  assert.strictEqual(r.paras[0].start, 0);
  const content = r.paras.filter((p) => !p.blank);
  assert.strictEqual(content[1].start, 3);
  // one collapsed blank paragraph between the two content paras
  assert.ok(r.paras.some((p) => p.blank));
});

test('parseInput: CRLF normalization, trailing marker at EOF, leading blank collapse', () => {
  const r = C.parseInput('\r\n\r\n【p1】\r\nhello\r\n【p2】');
  assert.strictEqual(r.markers[0].offset, 0);
  assert.strictEqual(r.markers[1].offset, 5); // EOF
  assert.strictEqual(r.paras[0].blank, false);
  assert.strictEqual(r.paras[r.paras.length - 1].text, 'hello');
});

test('parseInput on the shipped sample: 5 printed pages, all marker styles found', () => {
  const sample = fs.readFileSync(path.join(__dirname, '..', 'app', 'sample.txt'), 'utf8');
  const r = C.parseInput(sample);
  const nums = r.markers.map((m) => m.num);
  assert.deepStrictEqual(nums, [1, 2, 3, 4, 5]);
  // markers strictly increasing in offset, all within [0, length]
  let prev = -1;
  r.markers.forEach((m) => {
    assert.ok(m.offset > prev || m.offset === 0);
    assert.ok(m.offset >= 0 && m.offset <= r.length);
    prev = m.offset;
  });
});

/* ---------- pagination ---------- */

// build fake lines: each line is 10px high, one char per line, tops 0,10,20...
function fakeLines(n, h) {
  const lines = [];
  for (let i = 0; i < n; i++) {
    lines.push({ para: i, blank: false, start: i, end: i + 1, top: i * h, bottom: (i + 1) * h });
  }
  return lines;
}

test('paginate: greedy fills the box and covers every char once', () => {
  const lines = fakeLines(25, 10);
  const pages = C.paginate(lines, 55); // 5 lines/page: 10..50 fits, 60 doesn't
  assert.strictEqual(pages.length, 5);
  assert.strictEqual(pages[0].start, 0);
  assert.strictEqual(pages[0].end, 5);
  assert.strictEqual(pages[4].end, 25);
  // no overlap, no gap
  for (let i = 1; i < pages.length; i++) assert.strictEqual(pages[i].start, pages[i - 1].end);
});

test('paginate: a line taller than the box still gets its own page', () => {
  const lines = [
    { para: 0, blank: false, start: 0, end: 1, top: 0, bottom: 200 },
    { para: 1, blank: false, start: 1, end: 2, top: 200, bottom: 210 }
  ];
  const pages = C.paginate(lines, 50);
  assert.strictEqual(pages.length, 2);
  assert.deepStrictEqual([pages[0].start, pages[0].end], [0, 1]);
});

test('findPageForOffset: page starts open that page; EOF opens last page', () => {
  const pages = C.paginate(fakeLines(25, 10), 55);
  assert.strictEqual(C.findPageForOffset(pages, 0), 0);
  assert.strictEqual(C.findPageForOffset(pages, 4), 0);
  assert.strictEqual(C.findPageForOffset(pages, 5), 1);
  assert.strictEqual(C.findPageForOffset(pages, 25), 4);
  assert.strictEqual(C.findPageForOffset(pages, 999), 4);
});

test('round trip: prev/next walk the same deterministic page array', () => {
  const pages = C.paginate(fakeLines(103, 10), 75);
  // emulate the reader: next = index+1, prev = index-1 over the SAME array
  let idx = 0;
  const firstPageSnapshot = JSON.stringify(pages[0]);
  while (idx < pages.length - 1) idx++;
  while (idx > 0) idx--;
  assert.strictEqual(JSON.stringify(pages[idx]), firstPageSnapshot);
  assert.strictEqual(idx, 0);
});

test('findMarkerOffset: missing number returns -1 (caller stays put)', () => {
  const markers = [{ num: 1, offset: 0 }, { num: 3, offset: 9 }];
  assert.strictEqual(C.findMarkerOffset(markers, 3), 9);
  assert.strictEqual(C.findMarkerOffset(markers, 2), -1);
});

test('printedPagesOnScreen: marker at page start belongs to the screen page', () => {
  const markers = [{ num: 2, offset: 5 }, { num: 3, offset: 11 }];
  assert.deepStrictEqual(C.printedPagesOnScreen(markers, 0, 5), [2]);
  assert.deepStrictEqual(C.printedPagesOnScreen(markers, 6, 10), []);
  assert.deepStrictEqual(C.printedPagesOnScreen(markers, 11, 20), [3]);
});

test('paginate with blank lines: blanks keep an interval and never duplicate chars', () => {
  const lines = [
    { para: 0, blank: false, start: 0, end: 3, top: 0, bottom: 20 },
    { para: 1, blank: true, start: 3, end: 3, top: 20, bottom: 40 },
    { para: 2, blank: false, start: 3, end: 6, top: 40, bottom: 60 }
  ];
  const pages = C.paginate(lines, 100);
  assert.strictEqual(pages.length, 1);
  assert.strictEqual(pages[0].start, 0);
  assert.strictEqual(pages[0].end, 6);
});

console.log('\n' + passed + ' core tests passed');
