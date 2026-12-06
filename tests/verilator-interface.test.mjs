import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import verilator from '../lib/rtl/verilator.mjs';
import { draftFigure } from '../lib/draft.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures', 'rtl', 'iface');
const detected = await verilator.detect();

// Regression (#15): an interface instance was listed as an instance of a
// module the netlist does not hold, so draft threw a TypeError, and the
// connection through `l_if.data` was lost.
test('an interface instance becomes member nets, and draft connects through it', { skip: !detected.available && 'verilator not installed' }, async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figgen-test-'));
  try {
    const netlist = await verilator.extract({ files: [path.join(fixture, 'iface_top.sv')], top: 'iface_top', work_dir: workDir, source_root: fixture });
    const top = netlist.modules.find((m) => m.orig_name === 'iface_top');
    assert.deepEqual(top.instances.map((i) => i.name), ['u_a']);
    const member = top.nets.find((n) => n.name === 'l_if.data');
    assert.equal(member.width, 32);
    assert.equal(member.interface, 'link_if');
    assert.deepEqual(top.deps.find((d) => d.target === 'l_if.data').sources, ['in_i']);
    assert.equal(top.instances[0].connections.find((c) => c.port === 'd_i').expr.net, 'l_if.data');

    const { doc } = draftFigure(netlist, { preset: 'overview', scope: '' });
    const into = doc.nets.find((n) => n.rtl?.signal === 'l_if.data');
    assert.ok(into, 'the interface member is drawn as a net');
    assert.ok(into.sinks.some((s) => s.startsWith('p_u_a')), 'it feeds the stage instance');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

// An interface instance inside a generate block: the reference rewrite looked
// only at module-level CELLs, so g.l_if.data was declared but nothing drove or
// read it.
test('an interface instance in a generate block keeps its connections', { skip: !detected.available && 'verilator not installed' }, async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figgen-test-'));
  const dir = path.join(here, 'fixtures', 'rtl', 'iface_gen');
  try {
    const netlist = await verilator.extract({ files: [path.join(dir, 'iface_gen_top.sv')], top: 'iface_gen_top', work_dir: workDir, source_root: dir });
    const top = netlist.modules.find((m) => m.orig_name === 'iface_gen_top');
    assert.ok(top.nets.some((n) => n.name === 'g.l_if.data'), top.nets.map((n) => n.name).join(','));
    assert.deepEqual(top.deps.find((d) => d.target === 'g.l_if.data')?.sources, ['in_i']);
    assert.equal(top.instances.find((i) => i.name === 'g.u_a').connections.find((c) => c.port === 'd_i').expr.net, 'g.l_if.data');
    assert.deepEqual(netlist.diagnostics.filter((d) => d.code === 'rtl/xref-unresolved'), []);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
