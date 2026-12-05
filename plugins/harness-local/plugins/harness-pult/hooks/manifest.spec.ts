import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { parseMarkers } from './answer-blocks.ts';

const dir = new URL('..', import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, dir), 'utf8');

test('локальные markers: три ключа в прежнем порядке', () => {
  assert.deepEqual(parseMarkers(read('hooks/answer_markers.json')).map((m) => m.key), ['wait', 'risk', 'decided']);
});

test('plugin.json: name, version, без types', () => {
  const p = JSON.parse(read('.claude-plugin/plugin.json')) as Record<string, unknown>;
  assert.equal(p.name, 'harness-pult');
  assert.equal(p.version, '0.1.0');
  assert.equal('types' in p, false);
});

test('marketplace: нет pyright-quiet, Ponytail прежний', () => {
  const m = JSON.parse(read('../../.claude-plugin/marketplace.json')) as { plugins: { name: string; source: { sha?: string } }[] };
  assert.deepEqual(m.plugins.map((x) => x.name), ['ponytail']);
  assert.equal(m.plugins[0]?.source.sha, '16352ac229eb08a9598dcae48fe9f2b342567d86');
  assert.equal(existsSync(new URL('../pyright-quiet', dir)), false);
});

test('npm test запускает ровно оставшиеся spec/test файлы', () => {
  const script = (JSON.parse(read('package.json')) as { scripts: { test: string } }).scripts.test;
  const files = readdirSync(new URL('hooks/', dir)).filter((f) => /\.(spec|test)\.ts$/.test(f)).sort();
  assert.equal(files.length, 4);
  assert.ok(files.every((f) => script.includes(`hooks/${f}`)));
  assert.ok(files.every((f) => !read(`hooks/${f}`).includes(['claude-code', 'testing'].join('/'))));
});
