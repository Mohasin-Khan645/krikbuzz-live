import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexHtml = fs.readFileSync(path.join(frontendDir, 'index.html'), 'utf8');
const toggleSrc = fs.readFileSync(path.join(frontendDir, 'src/components/ui/ThemeToggle.tsx'), 'utf8');
const storeSrc = fs.readFileSync(path.join(frontendDir, 'src/stores/themeStore.ts'), 'utf8');

const scriptMatch = indexHtml.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch, 'Expected inline theme bootstrap script inside frontend/index.html');
const bootstrapScript = scriptMatch[1];

function createDomMock(initialStoredValue) {
  const storage = new Map();
  if (initialStoredValue !== undefined) {
    storage.set('krikbuzz-theme', initialStoredValue);
  }
  const attrs = new Map();
  const metaAttrs = new Map([['content', '#101D38']]);
  const docEl = {
    style: { colorScheme: '' },
    setAttribute: (k, v) => attrs.set(k, v),
    getAttribute: (k) => attrs.get(k),
  };
  const sandbox = {
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    document: {
      documentElement: docEl,
      querySelector: (sel) =>
        sel === 'meta[name="theme-color"]'
          ? { setAttribute: (k, v) => metaAttrs.set(k, v), getAttribute: (k) => metaAttrs.get(k) }
          : null,
    },
  };
  return { sandbox, attrs, metaAttrs, docEl };
}

test('first-time visitor defaults to Midnight Navy before React renders', () => {
  const { sandbox, attrs, metaAttrs, docEl } = createDomMock(undefined);
  vm.runInNewContext(bootstrapScript, sandbox);
  assert.equal(attrs.get('data-theme'), 'navy');
  assert.equal(docEl.style.colorScheme, 'dark');
  assert.equal(metaAttrs.get('content'), '#101D38');
});

test('persisted light theme applies before React renders after refresh', () => {
  const stored = JSON.stringify({ state: { theme: 'light' }, version: 0 });
  const { sandbox, attrs, metaAttrs, docEl } = createDomMock(stored);
  vm.runInNewContext(bootstrapScript, sandbox);
  assert.equal(attrs.get('data-theme'), 'light');
  assert.equal(docEl.style.colorScheme, 'light');
  assert.equal(metaAttrs.get('content'), '#F5F7FB');
});

test('invalid stored theme falls back safely to navy', () => {
  const stored = JSON.stringify({ state: { theme: 'dark' }, version: 0 });
  const { sandbox, attrs, metaAttrs } = createDomMock(stored);
  vm.runInNewContext(bootstrapScript, sandbox);
  assert.equal(attrs.get('data-theme'), 'navy');
  assert.equal(metaAttrs.get('content'), '#101D38');
});

test('corrupted localStorage JSON falls back safely to navy', () => {
  const { sandbox, attrs } = createDomMock('{corrupted json');
  vm.runInNewContext(bootstrapScript, sandbox);
  assert.equal(attrs.get('data-theme'), 'navy');
});

test('ThemeToggle shows destination theme label with accessible name', () => {
  assert.match(toggleSrc, /type="button"/);
  assert.match(toggleSrc, /onClick=\{toggleTheme\}/);
  assert.match(toggleSrc, /Switch to light theme/);
  assert.match(toggleSrc, /Switch to navy theme/);
  assert.match(toggleSrc, /data-testid="theme-toggle"/);
});

test('themeStore uses exclusively navy and light values', () => {
  assert.match(storeSrc, /export type ThemeMode = 'navy' \| 'light'/);
  assert.match(storeSrc, /value === 'light' \? 'light' : 'navy'/);
  assert.match(storeSrc, /root\.setAttribute\('data-theme', safeTheme\)/);
});
