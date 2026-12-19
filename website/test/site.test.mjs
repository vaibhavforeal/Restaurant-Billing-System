import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync('dist/index.html', 'utf8');

test('advertised device limits match the POS plans', () => {
  const plans = readFileSync('../packages/domain/src/licensing.ts', 'utf8');
  for (const name of ['Basic', 'Pro']) {
    const limit = plans.match(new RegExp(`name: "${name}",\\s*maxDevices: (\\d+)`))?.[1];
    assert.ok(limit, name);
    const section = html.split(`plan--${name.toLowerCase()}`)[1].split('</div>')[0];
    assert.ok(section.includes(`>${limit} devices<`), name);
  }
  assert.doesNotMatch(html, /unlimited (captains|devices)/i);
});

test('all seven module links have static panels', () => {
  const targets = [...html.matchAll(/href="#(m-[\w-]+)"/g)].map(match => match[1]);
  assert.equal(new Set(targets).size, 7);
  for (const target of targets) assert.ok(html.includes(`id="${target}"`), target);
});

test('demo and privacy links are available without scripts', () => {
  assert.match(html, /<noscript>[\s\S]*?href="https:\/\/wa\.me\/\d+\?text=[^"]+"[\s\S]*?<\/noscript>/);
  assert.match(html, /href="\/privacy\/"/);
  assert.match(readFileSync('dist/privacy/index.html', 'utf8'), /<h1[^>]*>Privacy<\/h1>/);
});
