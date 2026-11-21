const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const markdown = fs.readFileSync(path.resolve(__dirname, '../docs/cloudflare-setup.md'), 'utf8');
const html = fs.readFileSync(path.resolve(__dirname, '../docs/cloudflare-setup.html'), 'utf8');
const helpHome = fs.readFileSync(path.resolve(__dirname, '../docs/index.html'), 'utf8');
const mainSource = fs.readFileSync(path.resolve(__dirname, '../src/main.js'), 'utf8');

test('Cloudflare setup guide preserves the staged A through I sequence', () => {
  const headings = [...markdown.matchAll(/^## ([A-I])\. /gm)].map((match) => match[1]);
  assert.deepEqual(headings, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']);
  for (const heading of headings) assert.match(html, new RegExp(`<h2>${heading}\\.`));
});

test('Cloudflare guide contains the verified staging commands and safety boundaries', () => {
  for (const command of [
    'wrangler d1 create omelette-meta-staging --location oc',
    'wrangler kv namespace create OMELETTE_AUTH_HANDOFF_STAGING --config worker/wrangler.jsonc',
    'wrangler r2 bucket create omelette-media-staging --location oc',
    'wrangler d1 migrations apply omelette-meta-staging --remote --config worker/wrangler.jsonc',
    'wrangler workflows instances describe omelette-post-workflow-staging',
    'wrangler deploy --dry-run --config worker/wrangler.jsonc'
  ]) assert.match(markdown, new RegExp(command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(markdown, /Never enable `r2\.dev`/);
  assert.match(markdown, /do not\s+reuse or modify it/i);
  assert.match(markdown, /Production promotion is not part of this guide/);
  assert.doesNotMatch(markdown, /(?:secret|token|key)\s*[:=]\s*[A-Za-z0-9_-]{24,}/i);
});

test('bundled Help surfaces the Cloudflare staging guide', () => {
  assert.match(helpHome, /cloudflare-setup\.html/);
  assert.match(mainSource, /cloudflareSetup: \{ file: 'cloudflare-setup\.html'/);
  assert.match(mainSource, /label: 'Cloudflare Staging Setup'/);
});
