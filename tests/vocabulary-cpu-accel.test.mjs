import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateSchema } from '../lib/validate.mjs';
import { STATEFUL_KINDS } from '../lib/checks/datapath.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const vocabulary = JSON.parse(fs.readFileSync(path.join(root, 'schemas', 'function-vocabulary.json'), 'utf8')).kinds;

// #6: CPU / vector / accelerator function kinds, so those blocks need not be `custom`.
const ADDED = ['alu', 'fpu', 'mac', 'accumulator', 'register_file', 'crossbar', 'scoreboard', 'reservation_station', 'reorder_buffer', 'branch_predictor', 'tlb', 'cache'];

test('CPU and accelerator function kinds are in the schema and the vocabulary', async () => {
  const doc = JSON.parse(fs.readFileSync(path.join(root, 'examples', 'datapath-theme-sample.json'), 'utf8'));
  const el = doc.elements.find((e) => e.id === 'x0');
  for (const kind of ADDED) {
    el.function = { kind };
    assert.deepEqual(await validateSchema('datapath', doc), [], `${kind} passes the schema`);
    assert.ok(vocabulary[kind]?.display, `${kind} has a display name`);
    assert.doesNotMatch(vocabulary[kind].short, /\./, `${kind} short name is written out`);
  }
  for (const kind of ['accumulator', 'scoreboard', 'reorder_buffer', 'tlb', 'cache']) assert.ok(STATEFUL_KINDS.includes(kind), `${kind} may declare per-input latency`);
  for (const kind of ['alu', 'mac', 'crossbar']) assert.ok(!STATEFUL_KINDS.includes(kind), `${kind} is not stateful`);
});
