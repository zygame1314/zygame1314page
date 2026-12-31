import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onRequestGet } from '../functions/article/list.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function createMockArticles(count = 12) {
  return Array.from({ length: count }, (_, idx) => {
    const day = String(count - idx).padStart(2, '0');
    return {
      id: idx + 1,
      title: `Article ${idx + 1}`,
      date: `2026-01-${day}`,
      excerpt: `Excerpt for article ${idx + 1}`,
      thumbnail: `/static/images/thumb-${idx + 1}.webp`,
      contentUrl: `/articles/content/article-${idx + 1}.html`,
      tags: JSON.stringify([`tag-${(idx % 3) + 1}`]),
      aiAssistants: JSON.stringify(['GPT-4']),
    };
  });
}

function createMockD1(rows) {
  const calls = [];
  const sortedRows = [...rows].sort((a, b) => b.date.localeCompare(a.date));

  const DB = {
    prepare(sql) {
      const record = { sql, bindings: [] };
      const statement = {
        bind(...args) {
          record.bindings = args;
          return statement;
        },
        async all() {
          calls.push(record);
          const upper = sql.toUpperCase();
          if (upper.includes('LIMIT ? OFFSET ?')) {
            const [limit, offset] = record.bindings;
            return { results: sortedRows.slice(offset, offset + limit) };
          }
          if (upper.includes('LIMIT -1 OFFSET ?')) {
            const [offset] = record.bindings;
            return { results: sortedRows.slice(offset) };
          }
          return { results: sortedRows };
        },
      };
      return statement;
    },
  };

  return { DB, calls };
}

test('GET /article/list without pagination params returns all articles in descending date order', async () => {
  const rows = createMockArticles(12);
  const { DB, calls } = createMockD1(rows);

  const response = await onRequestGet({
    env: { DB },
    request: new Request('https://blog.zygame1314.com/article/list'),
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.length, 12);
  assert.equal(data[0].date, '2026-01-12');
  assert.equal(data[11].date, '2026-01-01');
  assert.deepEqual(data[0].tags, ['tag-1']);
  assert.deepEqual(data[0].aiAssistants, ['GPT-4']);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].sql, /LIMIT/i);
});

test('GET /article/list?limit=6&offset=0 returns first 6 articles in descending date order', async () => {
  const rows = createMockArticles(12);
  const { DB, calls } = createMockD1(rows);

  const response = await onRequestGet({
    env: { DB },
    request: new Request('https://blog.zygame1314.com/article/list?limit=6&offset=0'),
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.length, 6);
  assert.equal(data[0].id, 1);
  assert.equal(data[5].id, 6);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /LIMIT \? OFFSET \?/i);
  assert.deepEqual(calls[0].bindings, [6, 0]);
});

test('GET /article/list?limit=6&offset=6 returns second page of 6 articles', async () => {
  const rows = createMockArticles(12);
  const { DB, calls } = createMockD1(rows);

  const response = await onRequestGet({
    env: { DB },
    request: new Request('https://blog.zygame1314.com/article/list?limit=6&offset=6'),
  });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.length, 6);
  assert.equal(data[0].id, 7);
  assert.equal(data[5].id, 12);
  assert.deepEqual(calls[0].bindings, [6, 6]);
});

test('GET /article/list?limit=6 defaults offset to 0 and ?offset=6 uses LIMIT -1 OFFSET ?', async () => {
  const rows = createMockArticles(10);
  const { DB, calls } = createMockD1(rows);

  const res1 = await onRequestGet({
    env: { DB },
    request: new Request('https://blog.zygame1314.com/article/list?limit=6'),
  });
  assert.equal(res1.status, 200);
  assert.equal((await res1.json()).length, 6);
  assert.deepEqual(calls[0].bindings, [6, 0]);

  const res2 = await onRequestGet({
    env: { DB },
    request: new Request('https://blog.zygame1314.com/article/list?offset=6'),
  });
  assert.equal(res2.status, 200);
  assert.equal((await res2.json()).length, 4);
  assert.match(calls[1].sql, /LIMIT -1 OFFSET \?/i);
  assert.deepEqual(calls[1].bindings, [6]);
});

test('GET /article/list rejects negative, zero, floating-point, or non-numeric limit/offset with 400', async () => {
  const rows = createMockArticles(5);
  const { DB, calls } = createMockD1(rows);

  const invalidUrls = [
    'https://blog.zygame1314.com/article/list?limit=-1',
    'https://blog.zygame1314.com/article/list?limit=0',
    'https://blog.zygame1314.com/article/list?limit=abc',
    'https://blog.zygame1314.com/article/list?limit=1.5',
    'https://blog.zygame1314.com/article/list?limit=101',
    'https://blog.zygame1314.com/article/list?offset=-1',
    'https://blog.zygame1314.com/article/list?offset=xyz',
    'https://blog.zygame1314.com/article/list?limit=6&offset=2.5',
  ];

  for (const url of invalidUrls) {
    const response = await onRequestGet({
      env: { DB },
      request: new Request(url),
    });
    assert.equal(response.status, 400, `Expected 400 for ${url}`);
    const body = await response.json();
    assert.ok(body.error, `Expected error message for ${url}`);
  }

  assert.equal(calls.length, 0, 'Invalid pagination queries must not hit D1');
});

test('Build output separates waline, highlight, and lunar into async chunks without a catch-all vendor chunk', () => {
  const distAssetsDir = path.join(ROOT_DIR, 'dist', 'assets');
  const distIndexHtmlPath = path.join(ROOT_DIR, 'dist', 'index.html');
  assert.ok(fs.existsSync(distAssetsDir), 'dist/assets must exist (run npm run build first)');
  assert.ok(fs.existsSync(distIndexHtmlPath), 'dist/index.html must exist');

  const assetFiles = fs.readdirSync(distAssetsDir);
  const walineChunk = assetFiles.find(f => /^waline-.*\.js$/.test(f));
  const highlightChunk = assetFiles.find(f => /^highlight-.*\.js$/.test(f));
  const lunarChunk = assetFiles.find(f => /^lunar-.*\.js$/.test(f));
  const vendorChunk = assetFiles.find(f => /^vendor-.*\.js$/.test(f));

  assert.ok(walineChunk, 'Expected separate waline async JS chunk');
  assert.ok(highlightChunk, 'Expected separate highlight async JS chunk');
  assert.ok(lunarChunk, 'Expected separate lunar async JS chunk');
  assert.equal(vendorChunk, undefined, 'Catch-all vendor chunk must not exist');

  const indexHtml = fs.readFileSync(distIndexHtmlPath, 'utf8');
  assert.ok(!indexHtml.includes(walineChunk), 'dist/index.html must not eagerly load waline chunk');
  assert.ok(!indexHtml.includes(highlightChunk), 'dist/index.html must not eagerly load highlight chunk');
  assert.ok(!indexHtml.includes(lunarChunk), 'dist/index.html must not eagerly load lunar chunk');
  assert.match(
    indexHtml,
    /<link\s+rel="preload"\s+href="\/css\/lib\/fontawesome\/css\/all\.min\.css"\s+as="style"\s+onload="this\.onload=null;this\.rel='stylesheet'">/,
    'FontAwesome CSS must be loaded asynchronously in dist/index.html'
  );
});

test('Typography CSS declares font-display: swap for zpix', () => {
  const typographyCss = fs.readFileSync(path.join(ROOT_DIR, 'css', 'typography.css'), 'utf8');
  assert.match(typographyCss, /@font-face\s*\{[^}]*font-family:\s*'zpix'[^}]*font-display:\s*swap/s);

  const distAssetsDir = path.join(ROOT_DIR, 'dist', 'assets');
  const mainCssFile = fs.readdirSync(distAssetsDir).find(f => /^main-.*\.css$/.test(f));
  assert.ok(mainCssFile, 'Expected main CSS bundle in dist/assets');
  const mainCss = fs.readFileSync(path.join(distAssetsDir, mainCssFile), 'utf8');
  assert.match(mainCss, /font-display:\s*swap/);
});
