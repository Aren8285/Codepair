import assert from 'node:assert/strict';
import { test } from 'node:test';
import { topWords } from './main.ts';

test('counts words and returns the most frequent first', () => {
  assert.deepEqual(topWords('the cat the dog the bird', 2), [
    { word: 'the', count: 3 },
    { word: 'bird', count: 1 },
  ]);
});

test('ignores case, punctuation and one-letter words', () => {
  assert.deepEqual(topWords('A a. b, C! c c', 2), [
    { word: 'c', count: 3 },
  ]);
});

test('breaks ties alphabetically and honours the limit', () => {
  assert.deepEqual(topWords('beta alpha gamma beta alpha gamma delta', 4), [
    { word: 'alpha', count: 2 },
    { word: 'beta', count: 2 },
    { word: 'gamma', count: 2 },
    { word: 'delta', count: 1 },
  ]);
});

test('an empty text has no words', () => {
  assert.deepEqual(topWords('', 5), []);
});
