import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constrainEdge, edgeBounds, keyboardEdge } from '../src/trim.js';

test('moving an edge keeps the other edge fixed and stays inside the video', () => {
  const clip = { start: 4, end: 9 };
  assert.equal(constrainEdge(clip, 20, 'start', -8), 0);
  assert.equal(constrainEdge(clip, 20, 'start', 25), 8.5);
  assert.equal(constrainEdge(clip, 20, 'end', -2), 4.5);
  assert.equal(constrainEdge(clip, 20, 'end', 200), 20);
  assert.equal(constrainEdge(clip, 20, 'start', 7.24), 7.2);
  assert.equal(constrainEdge(clip, 20.026, 'end', 999), 20.026);
});

test('half-second limits survive decimal inputs and keyboard editing', () => {
  for (const n of [0.1, 0.3, 0.7, 1.2, 4.7, 7.7, 1000.2]) {
    const end = edgeBounds({ start: n }, 10000, 'end').min;
    assert.ok(end - n >= 0.5);
    const start = edgeBounds({ end: n + 2 }, 10000, 'start').max;
    assert.ok(n + 2 - start >= 0.5);
  }
  assert.equal(keyboardEdge('ArrowRight', 1, { min: 0, max: 2 }), 1.1);
  assert.equal(keyboardEdge('ArrowLeft', 3, { min: 0, max: 4 }, true), 2);
  assert.equal(keyboardEdge('Home', 3, { min: 1, max: 4 }), 1);
  assert.equal(keyboardEdge('End', 3, { min: 1, max: 4 }), 4);
  assert.equal(keyboardEdge('Enter', 1, { min: 0, max: 4 }), null);
});
