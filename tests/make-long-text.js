#!/usr/bin/env node
/*
 * Generate the on-demand pagination workload:
 *   - about 100,000 visible code points (十万字)
 *   - every paragraph is a single source line and stays <= MAX_PARA chars
 *   - mixed Chinese / English, with Latin words, numbers and punctuation
 *   - printed-page marker lines in every supported style, numbered sequentially
 *   - occasional blank lines between paragraphs
 *
 * Usage:
 *   node tests/make-long-text.js [outPath] [targetChars]
 * Defaults: tests/fixtures/long100k.txt, 100000 chars.
 *
 * The script only writes the fixture; the bench parses it with app core and
 * records marker offsets itself.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const outPath = process.argv[2] || path.join(__dirname, 'fixtures', 'long100k.txt');
const target = parseInt(process.argv[3] || '100000', 10);
const MAX_PARA = 500;

// Deterministic PRNG so the fixture is reproducible.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261202);
function pick(arr) { return arr[Math.floor(rnd() * arr.length)]; }

const CN_SENTENCES = [
  '清晨的阳光透过窗棂落在摊开的书页上，字迹在柔光里显得格外清晰。',
  '领读人缓缓念出纸书页码，每个人便从那一页的第一个字开始，不必追赶前文。',
  '中文按字符断行，英文按单词断行，两种规则在同一段落里同时生效。',
  '图书馆里很安静，只有翻页时纸张相碰的轻响和远处偶尔传来的脚步声。',
  '大字排版让老年读者也能轻松辨认，行距舒展，段落之间留出呼吸的空隙。',
  '她把书签夹在第三十二页，那是一章故事的转折点，也是人物初次相遇的地方。',
  '风从半开的窗户吹进来，吹动桌角的稿纸，也吹动了阅读者的思绪。',
  '按需分页意味着打开长稿时只测量眼前一屏所需的段落，首屏不再等待全文。',
  '测量层的字符节点有上限，用过的节点及时释放，已算出的屏界却仍然保留。',
  '改大字号之后，原来屏幕的第一个字依旧留在新屏之内，新屏从它所在行的行首开始。',
  '纸书换页标记嵌在正文流中，一屏可以跨过两个纸书页，标记照常出现。',
  '前后翻屏的区间首尾相接，既不重复也不遗漏，折返时回到完全相同的那一屏。',
  '远处的钟声敲了七下，读者合上书，却还记得最后一行句子的节奏。',
  '排版引擎根据阅读区的实际宽高连续分屏，窗口一变，所有屏界都可以重算。',
  '这个故事里有书信、有日记、有看似无关的批注，它们最终汇成同一条河流。',
  '标点符号与数字同样占用字宽，混排时需要让浏览器处理真实的断行机会。',
  '他习惯用铅笔在页边写下疑问，多年以后那些疑问比正文更能唤起记忆。',
  '阅读不是赛跑，不必急着翻到最后；每一屏都值得慢慢读完。',
  '旧书的纸张泛黄，带着一点灰尘与油墨混合的气味，那是时间的味道。',
  '技术应当隐身在阅读之后：读者只关心文字，不关心测量了多少节点。'
];

const EN_SENTENCES = [
  'The morning light crossed the long wooden table and rested on an open book.',
  'Pagination on demand measures only the paragraphs needed for the current screen.',
  'Mixed Chinese and English text wraps by characters for CJK and by words for Latin.',
  'A very long word such as pneumonoultramicroscopicsilicovolcanoconiosis breaks instead of overflowing.',
  'The quick brown fox jumps over the lazy dog while the reader turns the page.',
  'Typography matters: line height, letter spacing and paragraph gaps all change the screen count.',
  'She marked the printed page with a small ribbon and returned to the same sentence tomorrow.',
  'In a quiet library, the only sound was the soft rustle of pages being turned.',
  'Every screen interval is half-open: the next screen starts exactly where the previous one ends.',
  'When the font grows, the anchor character stays visible and the new screen begins at its line start.',
  'The API serves only the sample text; the manuscript never leaves the browser.',
  'Deterministic layout means that going forward and back reproduces the exact same screen.',
  'Numbers like 20261202 and symbols like p12 are recognized as printed page markers.',
  'The measurement ribbon uses the same width, font and line-height as the visible reading area.',
  'A bounded measurement layer keeps at most four thousand character nodes at any moment.',
  'Readers of all ages benefit from large type and generous spacing on a small screen.',
  'The chapter ended with a quiet sentence about reading together aloud.',
  'Resize the window or change the font size and the book is re-paginated around the anchor.',
  'Good software disappears into the activity it supports; here the activity is reading.',
  'No full-text measurement is required before the first screen can be shown.'
];

const MARKER_STYLES = [
  (n) => `【p${n}】`,
  (n) => `【${n}】`,
  (n) => `[p${n}]`,
  (n) => `[${n}]`,
  (n) => `[page ${n}]`,
  (n) => `第${n}页`,
  (n) => `p${n}`,
  (n) => `Page ${n}`
];

function buildParagraph() {
  // Compose one paragraph from 1-4 sentences, mixing languages, and keep it
  // safely under MAX_PARA code points.
  const parts = [];
  let len = 0;
  const want = 1 + Math.floor(rnd() * 4);
  for (let i = 0; i < want; i++) {
    const useEn = rnd() < 0.42;
    const s = pick(useEn ? EN_SENTENCES : CN_SENTENCES);
    // Occasionally embed a short inline Latin/number fragment in a CN sentence.
    let piece = s;
    if (!useEn && rnd() < 0.35) {
      piece = s.replace('。', pick([
        '，reading 与 typography 同在一行。',
        '，编号 2026 与页码 037 也混在其中。',
        '，关键词 pagination、layout、anchor 依次出现。',
        '（参见第 12 章，figure-3 与 table_2）。'
      ]));
    }
    const add = Array.from(piece).length;
    if (len + add > MAX_PARA - 4) break;
    parts.push(piece);
    len += add;
    if (rnd() < 0.25) {
      const frag = pick([' 1234567890', ' numbers 42', ' OCR—校对', ' 99.9%', ' v2.1.0']);
      if (len + Array.from(frag).length <= MAX_PARA) { parts.push(frag); len += Array.from(frag).length; }
    }
  }
  let text = parts.join('');
  // Hard guarantee on code-point length.
  const cps = Array.from(text);
  if (cps.length > MAX_PARA) text = cps.slice(0, MAX_PARA).join('');
  return text;
}

function main() {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const lines = [];
  let visible = 0;
  let pageNum = 0;
  let parasSinceMarker = 0;
  const markerEvery = 6 + Math.floor(rnd() * 4); // 6-9 paragraphs per printed page

  // Opening marker so offset 0 is a printed page.
  pageNum += 1;
  lines.push(MARKER_STYLES[0](pageNum));

  while (visible < target) {
    const para = buildParagraph();
    const plen = Array.from(para).length;
    if (visible + plen > target + MAX_PARA) {
      // Trim the final paragraph to land close to target.
      const need = target - visible;
      if (need >= 20) {
        const trimmed = Array.from(para).slice(0, need).join('');
        lines.push(trimmed);
        visible += Array.from(trimmed).length;
      }
      break;
    }
    lines.push(para);
    visible += plen;
    parasSinceMarker += 1;
    if (rnd() < 0.18) lines.push(''); // blank separator (collapsed by parser)
    if (parasSinceMarker >= markerEvery && visible < target - 800) {
      pageNum += 1;
      lines.push(pick(MARKER_STYLES)(pageNum));
      parasSinceMarker = 0;
    }
  }

  // Ensure a far marker exists near 90% and a final marker with content.
  pageNum += 1;
  lines.push(MARKER_STYLES[5](pageNum)); // 第N页 style near the end
  const tail = buildParagraph();
  lines.push(tail);
  visible += Array.from(tail).length;

  const text = lines.join('\n') + '\n';
  fs.writeFileSync(outPath, text, 'utf8');

  // Report via the same parser the app uses, so offsets are authoritative.
  const C = require(path.join(__dirname, '..', 'app', 'static', 'js', 'core.js'));
  const parsed = C.parseInput(text);
  const maxPara = Math.max.apply(null, parsed.paras.filter((p) => !p.blank).map((p) => Array.from(p.text).length));
  const far = parsed.markers[Math.floor(parsed.markers.length * 0.9)] || parsed.markers[parsed.markers.length - 1];
  const report = {
    outPath,
    bytes: Buffer.byteLength(text, 'utf8'),
    visibleChars: parsed.length,
    targetChars: target,
    paragraphs: parsed.paras.length,
    contentParagraphs: parsed.paras.filter((p) => !p.blank).length,
    maxParagraphChars: maxPara,
    markers: parsed.markers.length,
    firstMarker: parsed.markers[0],
    farMarker: far,
    lastMarker: parsed.markers[parsed.markers.length - 1]
  };
  console.log(JSON.stringify(report, null, 2));
}

main();
