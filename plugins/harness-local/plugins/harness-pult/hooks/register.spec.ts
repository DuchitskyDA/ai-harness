import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from './register.ts';

test('register ставит одну подписку: ui.render AssistantMessage', () => {
  const calls: unknown[][] = [];
  const on = (...args: unknown[]): { catch: () => void } => {
    calls.push(args);
    return { catch: () => undefined };
  };
  register(on as never);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[0], 'ui.render');
  assert.deepEqual(calls[0]?.[1], { component: 'AssistantMessage' });
});
