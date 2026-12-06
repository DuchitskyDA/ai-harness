import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
type Handler = ($: unknown, e: unknown, next: (e: unknown) => unknown) => Promise<unknown>;

const saved = Object.getOwnPropertyDescriptor(globalThis, 'h');
afterEach(() => {
  if (saved) Object.defineProperty(globalThis, 'h', saved);
  else Reflect.deleteProperty(globalThis, 'h');
});

const MARKERS =
  '{"markers": [{"key": "risk", "start": "**Риск:**", "block": "list"}, {"key": "decided", "start": "**Решил за тебя:**", "block": "line"}]}';

// Свежий экземпляр модуля на тест: cache маркеров живёт в модуле.
async function setup(file: string | Error): Promise<{ handler: Handler; reads: string[]; $: unknown }> {
  Object.defineProperty(globalThis, 'h', {
    configurable: true,
    writable: true,
    value: (type: unknown, props: Record<string, unknown>, ...children: unknown[]): Node => ({ type, props, children }),
  });
  const { registerAnswers } = (await import(`./answers.ts?${Math.random()}`)) as typeof import('./answers.ts');
  let handler: Handler | undefined;
  registerAnswers(((_name: string, _m: unknown, fn: Handler) => (handler = fn)) as never);
  const reads: string[] = [];
  const box = (props: Record<string, unknown>): Node => ({ type: 'Box', props, children: [] });
  const $ = {
    plugin: { root: '/p with space/harness-pult' },
    fs: {
      read: (p: string): Promise<string> => {
        reads.push(p);
        return file instanceof Error ? Promise.reject(file) : Promise.resolve(file);
      },
    },
    ui: { resolve: () => ({ Box: box, Text: 'Text', Markdown: 'Markdown' }) },
  };
  return { handler: handler as Handler, reads, $ };
}

test('risk и decided подсвечены из локального файла', async () => {
  const s = await setup(MARKERS);
  const e = { props: { text: 'a\n\n**Риск:** x\n**Решил за тебя:** y' } };
  const out = (await s.handler(s.$, e, () => 'plain')) as Node;
  assert.notEqual(out, 'plain');
  assert.equal(out.type, 'Box');
  assert.deepEqual(s.reads, ['/p with space/harness-pult/hooks/answer_markers.json']);
});

test('summary и текст без marker идут в next тем же объектом', async () => {
  const s = await setup(MARKERS);
  const e = { props: { text: '**Риск:** x', isSummary: true } };
  assert.equal(await s.handler(s.$, e, (x) => x), e);
  const e2 = { props: { text: 'просто' } };
  assert.equal(await s.handler(s.$, e2, (x) => x), e2);
});

test('нечитаемый ресурс - обычный текст через next', async () => {
  const s = await setup(new Error('нет файла'));
  assert.equal(await s.handler(s.$, { props: { text: '**Риск:** x' } }, () => 'plain'), 'plain');
});
