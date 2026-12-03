import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FailureStreak } from '../plugins/dsh-plugin-embodied-guard/failure-streak.ts';

test('allows three consecutive failures and blocks the fourth attempt', () => {
  const streak = new FailureStreak();

  assert.equal(streak.blocked('move-arm'), false);
  streak.record('move-arm', true);
  assert.equal(streak.blocked('move-arm'), false);

  streak.record('move-arm', true);
  assert.equal(streak.blocked('move-arm'), false);

  streak.record('move-arm', true);
  assert.equal(streak.blocked('move-arm'), true);
});

test('does not block other signatures', () => {
  const streak = new FailureStreak();

  streak.record('grasp', true);
  streak.record('grasp', true);
  streak.record('grasp', true);

  assert.equal(streak.blocked('grasp'), true);
  assert.equal(streak.blocked('lift'), false);
});

test('failure of another signature breaks the previous streak', () => {
  const streak = new FailureStreak();

  streak.record('grasp', true);
  streak.record('grasp', true);
  assert.equal(streak.blocked('grasp'), false);

  streak.record('lift', true);
  assert.equal(streak.blocked('lift'), false);

  streak.record('grasp', true);
  assert.equal(streak.blocked('grasp'), false);
});

test('success clears the failure streak', () => {
  const streak = new FailureStreak();

  streak.record('home', true);
  streak.record('home', true);
  streak.record('home', false);
  assert.equal(streak.blocked('home'), false);

  streak.record('home', true);
  streak.record('home', true);
  assert.equal(streak.blocked('home'), false);

  streak.record('home', true);
  assert.equal(streak.blocked('home'), true);

  streak.record('home', false);
  assert.equal(streak.blocked('home'), false);
});
