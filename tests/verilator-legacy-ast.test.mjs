import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import verilator from '../lib/rtl/verilator.mjs';
import { normalizeVerilatorJson } from '../lib/rtl/verilator-json.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures', 'rtl', 'legacy');
const detected = await verilator.detect();

// Rewrite a current Verilator JSON tree into the shapes older releases emit,
// so one installed Verilator covers both:
// - 5.022 CELL has no modName, only modp (#1);
// - 5.022 ALWAYS carries its SENTREE inside `sensesp`, not `sentreep` (#5);
// - up to 5.02x SEL carries its width as a CONST child `widthp`, newer
//   releases as a `widthConst` attribute.
function toLegacy(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach(toLegacy); return; }
  if (node.type === 'CELL') delete node.modName;
  if (node.type === 'ALWAYS' && node.sentreep) { node.sensesp = [...node.sentreep, ...(node.sensesp || [])]; delete node.sentreep; }
  if (node.type === 'SEL' && Number.isInteger(node.widthConst)) { node.widthp = [{ type: 'CONST', name: `32'h${node.widthConst.toString(16)}` }]; delete node.widthConst; }
  for (const [key, value] of Object.entries(node)) if (key !== 'dtypep' && value && typeof value === 'object') toLegacy(value);
}

const summary = (netlist) => netlist.modules.map((m) => ({
  module: m.orig_name,
  registers: m.registers.map((r) => `${r.name}/${r.width}`),
  instances: m.instances.map((i) => `${i.name}:${i.orig_module}`),
  seq: m.deps.filter((d) => d.kind === 'seq').map((d) => ({ target: d.target, slices: d.slices })),
}));

test('the adapter reads both the current and the 5.022 AST shapes alike', { skip: !detected.available && 'verilator not installed' }, async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figgen-test-'));
  try {
    const request = { files: [path.join(fixture, 'legacy_top.sv')], top: 'legacy_top', work_dir: workDir, source_root: fixture };
    const current = await verilator.extract(request);
    const tree = JSON.parse(fs.readFileSync(path.join(workDir, 'tree.pass1.json'), 'utf8'));
    const meta = JSON.parse(fs.readFileSync(path.join(workDir, 'tree.pass1.meta.json'), 'utf8'));
    toLegacy(tree);
    const legacy = normalizeVerilatorJson(tree, meta, { adapterVersion: '5.022', sourceRoot: fixture, top: 'legacy_top' });

    const child = summary(current).find((m) => m.module === 'legacy_child');
    assert.deepEqual(child.registers, ['low_o/16']);
    assert.deepEqual(child.seq, [{ target: 'low_o', slices: { wide_i: '15:0' } }]);
    assert.deepEqual(summary(current).find((m) => m.module === 'legacy_top').instances, ['u_child:legacy_child']);
    assert.deepEqual(summary(legacy), summary(current));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
