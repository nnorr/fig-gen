import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import verilator from '../lib/rtl/verilator.mjs';
import { draftMicroarch } from '../lib/draft-microarch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures', 'soc', 'rtl');
const detected = await verilator.detect();

// #10: the clock/reset/interrupt omission is declared in the caption, and
// keepInfra draws those connections in their own line class instead.
test('microarch draft: infrastructure omission is captioned, keepInfra draws it', { skip: !detected.available && 'verilator not installed' }, async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figgen-test-'));
  try {
    const netlist = await verilator.extract({ files: [path.join(fixture, 'soc_min.sv')], top: 'soc_min_top', work_dir: workDir, source_root: fixture });
    const omitted = draftMicroarch(netlist);
    assert.match(omitted.doc.meta.caption, /Clock, reset and interrupt signals omitted\./);
    assert.ok(!(omitted.doc.links || []).some((l) => ['clock', 'reset', 'interrupt'].includes(l.class)));
    assert.ok(omitted.notes.some((n) => /--keep-infra/.test(n)));

    const kept = draftMicroarch(netlist, { keepInfra: true });
    assert.doesNotMatch(kept.doc.meta.caption, /omitted/);
    assert.ok(kept.doc.links.some((l) => l.class === 'interrupt' && l.from === 'u_uart'), 'the UART interrupt is an interrupt line');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

// #9 follow-up: an AHB/APB SoC whose address decode sits in the top's glue
// logic (no interconnect block) still draws its buses: one manager with two or
// more subordinates is a shared bus, and the bridge attaches to both.
test('microarch draft: a glue-decoded AHB/APB SoC gets both fabrics', { skip: !detected.available && 'verilator not installed' }, async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figgen-test-'));
  try {
    const netlist = await verilator.extract({ files: [path.join(fixture, 'soc_min.sv')], top: 'soc_min_top', work_dir: workDir, source_root: fixture });
    const { doc } = draftMicroarch(netlist);
    assert.deepEqual(doc.fabrics.map((f) => f.protocol).sort(), ['AHB', 'APB']);
    const on = (fab) => doc.attachments.filter((a) => a.fabric === doc.fabrics.find((f) => f.protocol === fab).id).map((a) => `${a.block}:${a.role}`).sort();
    assert.deepEqual(on('AHB'), ['u_acc:subordinate', 'u_br:subordinate', 'u_cpu:manager', 'u_sram:subordinate']);
    assert.deepEqual(on('APB'), ['u_br:manager', 'u_timer:subordinate', 'u_uart:subordinate']);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

// An open OUTPUT on an attached bus interface is an unused feature (a CPU's
// look-ahead outputs), not a broken attachment; agents deleted the rtl.port
// mapping to get past it, losing the check. Only open inputs are errors.
test('crosscheck: open outputs under an attachment prefix are not errors', { skip: !detected.available && 'verilator not installed' }, async () => {
  const { crosscheckSoc } = await import('../lib/rtl/crosscheck.mjs');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figgen-test-'));
  try {
    const netlist = await verilator.extract({ files: [path.join(fixture, 'soc_min.sv')], top: 'soc_min_top', work_dir: workDir, source_root: fixture });
    const { doc } = draftMicroarch(netlist);
    // u_timer leaves its irq_o output open; u_uart drives its irq_o.
    const at = doc.attachments.find((a) => a.block === 'u_timer');
    at.rtl = { ...(at.rtl || {}), instance: 'u_timer', port: 'irq' };
    const { diagnostics, stats } = crosscheckSoc(doc, netlist);
    assert.deepEqual(diagnostics.filter((d) => d.code === 'rtl/bus-port-unconnected'), []);
    assert.equal(stats.busPortsUnused, 1);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

// An interrupt and a data connection between the same two blocks are two
// links: keepInfra must not turn the data link into an interrupt, in either
// port order.
test('microarch draft: keepInfra keeps a data link next to an interrupt between the same blocks', { skip: !detected.available && 'verilator not installed' }, async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figgen-test-'));
  try {
    for (const order of ['irq_i, data_i', 'data_i, irq_i']) {
      const src = path.join(workDir, `pair_${order.startsWith('irq') ? 'a' : 'b'}.sv`);
      const ports = { irq_i: 'input logic irq_i', data_i: 'input logic [31:0] data_i' };
      fs.writeFileSync(src, `module prod(input logic clk, output logic irq_o, output logic [31:0] data_o);
  always_ff @(posedge clk) begin irq_o <= ~irq_o; data_o <= data_o + 32'd1; end
endmodule
module cons(input logic clk, ${order.split(', ').map((p) => ports[p]).join(', ')}, output logic [31:0] q);
  always_ff @(posedge clk) q <= irq_i ? data_i : q;
endmodule
module pair_top(input logic clk, output logic [31:0] q);
  logic irq; logic [31:0] data;
  prod u_prod(.clk(clk), .irq_o(irq), .data_o(data));
  cons u_cons(.clk(clk), ${order.split(', ').map((p) => `.${p}(${p === 'irq_i' ? 'irq' : 'data'})`).join(', ')}, .q(q));
endmodule
`);
      const netlist = await verilator.extract({ files: [src], top: 'pair_top', work_dir: path.join(workDir, order.length + order[0]), source_root: workDir });
      const classes = (doc) => (doc.links || []).filter((l) => l.from === 'u_prod' && l.to === 'u_cons').map((l) => l.class).sort();
      assert.deepEqual(classes(draftMicroarch(netlist).doc), ['data'], order);
      assert.deepEqual(classes(draftMicroarch(netlist, { keepInfra: true }).doc), ['data', 'interrupt'], order);
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
