import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const mdSrc = fs.readFileSync(path.resolve('frontend/src/components/ai/MarkdownContent.tsx'), 'utf8');

test('MarkdownContent never uses dangerouslySetInnerHTML or innerHTML', () => {
  const codeOnly = mdSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.doesNotMatch(codeOnly, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(codeOnly, /\.innerHTML\s*=/);
});

test('MarkdownContent supports H1-H4, nested lists, blockquotes, horizontal rules, tables, and code copy', () => {
  assert.match(mdSrc, /\^#{1,4}|#\{1,4\}/);
  assert.match(mdSrc, /parseListBlock/);
  assert.match(mdSrc, /renderListItems/);
  assert.match(mdSrc, /<blockquote/);
  assert.match(mdSrc, /isHorizontalRule/);
  assert.match(mdSrc, /<hr\b/);
  assert.match(mdSrc, /<table\b/);
  assert.match(mdSrc, /Copy code block/);
  assert.match(mdSrc, /overflow-x-auto/);
});

test('MarkdownContent sanitizes links and rejects non-http(s) URLs', () => {
  assert.match(mdSrc, /u\.protocol === 'https:' \|\| u\.protocol === 'http:'/);
  assert.match(mdSrc, /isSafeUrl\(linkMatch\[2\]\)/);
  assert.match(mdSrc, /rel="noopener noreferrer"/);
});

test('MarkdownContent supports LaTeX math delimiters safely via formatMathExpression', () => {
  assert.match(mdSrc, /export function formatMathExpression/);
  assert.match(mdSrc, /startsWith\('\$\$'\)/);
  assert.match(mdSrc, /\\frac/);
  assert.match(mdSrc, /\\times/);
  assert.match(mdSrc, /SUBSCRIPT_MAP/);
});
