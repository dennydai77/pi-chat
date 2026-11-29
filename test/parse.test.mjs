// node --test test/*.test.mjs
//
// Parsing always ends. Text from a model is parsed again for every piece that arrives, so one
// line the parser never gets past freezes the whole page.
//
// The parsing happens in another process. That process is killed when it spends too long on one
// text or uses too much memory, so a parser that hangs makes these tests fail, not hang.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('./parse-child.mjs', import.meta.url));
const LIMIT_MS = 3000;          // for any single text; normally well under a millisecond
const START_MS = 15000;         // for the process to start
const MEMORY_MB = 256;

/** Parse every text. Resolves to [{ ms, blocks }], or rejects naming the text that did not end. */
function parseAll(inputs, { keep = false } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${MEMORY_MB}`, CHILD, keep ? 'keep' : 'time'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let at = -1, tail = '', stalled = false, timer;
    const watch = (ms) => { clearTimeout(timer); timer = setTimeout(() => { stalled = true; child.kill('SIGKILL'); }, ms); };
    watch(START_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      watch(LIMIT_MS);
      const lines = (tail + chunk).split('\n');
      tail = lines.pop();
      for (const line of lines) if (/^\d+$/.test(line)) at = Number(line); else tail = line;
    });
    child.stdin.on('error', () => {});     // it may be gone before it has read everything
    child.on('error', (error) => { clearTimeout(timer); fail(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        const results = JSON.parse(tail);
        const slow = results.findIndex((r) => r.ms > LIMIT_MS);
        if (slow < 0) return done(results);
        return fail(new Error(`took ${Math.round(results[slow].ms)} ms: text ${slow}, ${JSON.stringify(inputs[slow])}`));
      }
      const why = stalled ? `no progress for ${LIMIT_MS} ms` : 'stopped by itself, probably out of memory';
      return fail(new Error(`parsing did not end (${why}): text ${at}, ${JSON.stringify(inputs[at])}`));
    });
    child.stdin.end(JSON.stringify(inputs));
  });
}

const EXAMPLES = {
  'a code block': '```html\n<b>\n```',
  'three backticks around one line': '```npm test```',
  'a fence with attributes': '```js title="a.js"\nx\n```',
  'a fence with a path': '```src/main.js\nx\n```',
  'a fence with braces': '```{python}\nx\n```',
  'tildes and words': '~~~ some words',
  'a fence with markup': '```html"><img src=x onerror=1>\nx\n```',
  'three backticks inside a sentence': 'run ```npm test``` now',
  'an indented fence with attributes': '    ```js title=x',
  'a fence that is still being written': '```js t',
  'a fence with words, after a paragraph': 'hello\n```a b',
  'markup in a paragraph': '<img src=x onerror=1><script>1</script>',
};
// "." in a pattern does not match these two, so such a line looks like a heading to one check and not to another
const SEPARATORS = {
  'a heading with U+2028': '# a b',
  'a heading with U+2029': 'text\n### a b\ntext',
  'U+2028 where a heading has its space': '# x y',
  'a fence with U+2028': '```js x',
  'other blocks with U+2028': '- a b\n1. a b\n> a b\n| a  | b |\n|---|---|\n| c | d |',
};

const text = (blocks) => JSON.stringify(blocks);

test('every example ends, and no line is lost', { timeout: 60000 }, async () => {
  const all = { ...EXAMPLES, ...SEPARATORS };
  const results = await parseAll(Object.values(all), { keep: true });
  const blocks = Object.fromEntries(Object.keys(all).map((name, k) => [name, results[k].blocks]));
  assert.deepEqual(blocks['a code block'], [{ type: 'pre', lang: 'html', text: '<b>' }]);       // as before
  assert.deepEqual(blocks['three backticks around one line'], [{ type: 'p', children: [{ type: 'code', text: 'npm test' }] }]);
  assert.deepEqual(blocks['tildes and words'], [{ type: 'p', children: [{ type: 'text', text: '~~~ some words' }] }]);
  assert.equal(blocks['a fence with words, after a paragraph'].length, 2);
  assert.equal(blocks['a heading with U+2028'][0].type, 'p');
  for (const [name, part] of [['a fence with attributes', 'title='], ['a fence with a path', 'src/main.js'],
    ['a fence with braces', '{python}'], ['a fence with markup', '<img src=x onerror=1>'], ['a heading with U+2029', '### a']]) {
    assert.ok(text(blocks[name]).includes(part), name);
  }
});

test('every step ends when the text arrives one character at a time', { timeout: 60000 }, async () => {
  const whole = [...Object.values(EXAMPLES), ...Object.values(SEPARATORS)];
  const steps = [];
  for (const source of [...whole, whole.join('\n'), whole.join('\n\n')]) {
    for (let n = 1; n <= source.length; n++) steps.push(source.slice(0, n));
  }
  assert.equal((await parseAll(steps)).length, steps.length);
});

/** The same numbers every time for the same seed (mulberry32). */
function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FENCES = ['`', '``', '```', '````', '~', '~~~', '~~~~~', ' ', '   ', '    ', '\n', '\n', '\n\n', 'a', 'js', 'some words', 'x=1', '字'];
const EVERYTHING = [...FENCES, '#', '## ', '####', '- ', '* ', '+', '1. ', '12)', '> ', '|', '| a | b |', '|---|', '|:-:|---:|', '---', ':', '\\|',
  '*', '**', '\t', '\r', '\r\n', ' ', ' ', ' ', '\u0085', '﻿', '\v', '<b>', '\ud800', '🙂'];

for (const [name, pieces, seed] of [['backticks, tildes, spaces, newlines and words', FENCES, 20261129], ['every kind of block', EVERYTHING, 92116202]]) {
  test(`random text always ends: ${name}`, { timeout: 120000 }, async () => {
    const next = random(seed);
    const pick = (n) => Math.floor(next() * n);
    const inputs = Array.from({ length: 10000 }, () => Array.from({ length: 1 + pick(40) }, () => pieces[pick(pieces.length)]).join(''));
    assert.equal((await parseAll(inputs)).length, inputs.length);
  });
}
