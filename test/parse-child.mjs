// Helper for parse.test.mjs, run as a separate process that can be stopped at any moment.
// Reads a JSON array of texts from stdin and parses and renders each one. Writes a line
// before each text (so the parent knows which one it is on), and the results at the end.

import { readFileSync, writeSync } from 'node:fs';
import { parseMarkdown, renderMarkdown } from '../pi-chat.js';

const node = () => ({ style: {}, append() {} });
const doc = { createElement: node, createTextNode: node, createDocumentFragment: node };

const inputs = JSON.parse(readFileSync(0, 'utf8'));
const keep = process.argv[2] === 'keep';
const results = [];
inputs.forEach((text, i) => {
  writeSync(1, `${i}\n`);                 // not buffered: it is out before the parsing starts
  const started = performance.now();
  const blocks = parseMarkdown(text);
  renderMarkdown(doc, text);
  results.push({ ms: performance.now() - started, blocks: keep ? blocks : undefined });
});
process.stdout.write(`${JSON.stringify(results)}\n`);
