import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMarkers, splitAnswer } from './answer-blocks.ts';

// Литерал повторяет hooks/answer_markers.json.
const MARKERS_JSON =
  '{"about": "x", "markers": [{"key": "wait", "start": "**Ждёт тебя:**", "block": "list"}, ' +
  '{"key": "risk", "start": "**Риск:**", "block": "list"}, ' +
  '{"key": "decided", "start": "**Решил за тебя:**", "block": "line"}]}';
const markers = parseMarkers(MARKERS_JSON);

const CASE_1 =
  'Готово.\n\n**Ждёт тебя:** реши, куда класть DESIGN.md\n- вариант 1\n- вариант 2\n\n' +
  '**Риск:** hooks.py растёт\n**Решил за тебя:** оставил worker\nХвост.';
const glue = (parts: ReturnType<typeof splitAnswer>): string =>
  parts.map((p, i) => '\n'.repeat(i === 0 ? p.gap : p.gap + 1) + p.text).join('');
const CASE_5 = '**Ждёт тебя:**\n  - a\n1. b\n\n- c';
const CASES = [
  CASE_1,
  'Смотри **Ждёт тебя:** выше',
  '```\n**Риск:** пример\n```',
  '  **Риск:** с отступом',
  CASE_5,
  'просто текст',
  '',
  'a\n\n',
  '\nb',
];

test('три блока свода', () => {
  assert.deepEqual(splitAnswer(CASE_1, markers), [
    { kind: 'plain', gap: 0, text: 'Готово.' },
    { kind: 'marker', gap: 1, key: 'wait', text: '**Ждёт тебя:** реши, куда класть DESIGN.md\n- вариант 1\n- вариант 2' },
    { kind: 'marker', gap: 1, key: 'risk', text: '**Риск:** hooks.py растёт' },
    { kind: 'marker', gap: 0, key: 'decided', text: '**Решил за тебя:** оставил worker' },
    { kind: 'plain', gap: 0, text: 'Хвост.' },
  ]);
});

test('упоминание внутри строки не блок', () => {
  assert.deepEqual(splitAnswer('Смотри **Ждёт тебя:** выше', markers), [
    { kind: 'plain', gap: 0, text: 'Смотри **Ждёт тебя:** выше' },
  ]);
});

test('внутри ``` не блок', () => {
  const text = '```\n**Риск:** пример\n```';
  assert.deepEqual(splitAnswer(text, markers), [{ kind: 'plain', gap: 0, text }]);
});

test('отступ - не блок', () => {
  const text = '  **Риск:** с отступом';
  assert.deepEqual(splitAnswer(text, markers), [{ kind: 'plain', gap: 0, text }]);
});

test('list: отступ и 1. продолжают, пустая строка рвёт', () => {
  assert.deepEqual(splitAnswer(CASE_5, markers), [
    { kind: 'marker', gap: 0, key: 'wait', text: '**Ждёт тебя:**\n  - a\n1. b' },
    { kind: 'plain', gap: 1, text: '- c' },
  ]);
});

test('без маркеров - один plain', () => {
  assert.deepEqual(splitAnswer('раз\nдва', markers), [{ kind: 'plain', gap: 0, text: 'раз\nдва' }]);
});

test('parseMarkers: файл свода, BOM, мусор', () => {
  assert.equal(markers.length, 3);
  assert.equal(parseMarkers('﻿' + MARKERS_JSON).length, 3);
  assert.deepEqual(parseMarkers('{"markers": [{"key": 1, "start": "x", "block": "line"}]}'), []);
  assert.deepEqual(parseMarkers('{"markers": [{"key": "a", "start": "x", "block": "box"}]}'), []);
  assert.deepEqual(parseMarkers('не json'), []);
});

test('склейка частей равна тексту', () => {
  assert.ok(CASES.every((t) => glue(splitAnswer(t, markers)) === t));
});

test('пустые строки между частями: ноль - ноль, несколько - их число', () => {
  const text = 'а\n**Риск:** б\n\n\nв\n\n**Решил за тебя:** г';
  assert.deepEqual(splitAnswer(text, markers).map((p) => p.gap), [0, 0, 2, 1]);
});
