import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import verilator from '../lib/rtl/verilator.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = (args) => spawnSync(process.execPath, [path.join(root, 'cli', 'fig-gen.mjs'), ...args], { encoding: 'utf8' });
const detected = await verilator.detect();

// A failing command names the problem in one line and lists its next steps as
// `fix:` lines; it never dumps a bare stack trace.
test('an unexpected failure prints a diagnostic with fix lines, not a stack', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figgen-cli-'));
  try {
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{"figure_type": "datapath"');
    const r = cli(['render', 'datapath', bad, path.join(dir, 'out')]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /^error input\/invalid-json: /m);
    assert.match(r.stderr, /^ {2}fix: /m);
    assert.doesNotMatch(r.stderr, /^\s+at /m, 'no stack frames');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('draft/budget-exceeded shows how to narrow the scope', { skip: !detected.available && 'verilator not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figgen-cli-'));
  try {
    // RTL inside the skill is refused as evidence: work on a copy.
    const fixture = path.join(dir, 'rtl');
    fs.mkdirSync(fixture);
    fs.copyFileSync(path.join(root, 'tests', 'fixtures', 'rtl', 'iface', 'iface_top.sv'), path.join(fixture, 'iface_top.sv'));
    const netlist = await verilator.extract({ files: [path.join(fixture, 'iface_top.sv')], top: 'iface_top', work_dir: path.join(dir, 'w'), source_root: fixture });
    const n = path.join(dir, 'n.json');
    fs.writeFileSync(n, JSON.stringify(netlist));
    const r = cli(['draft', '--view', 'overview', '--scope', '', '--netlist', n, '--out', path.join(dir, 'f.json'), '--budget-seconds', '0']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /^error draft\/budget-exceeded: /m);
    assert.match(r.stderr, /^ {2}fix: .*(--scope|--blackbox)/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A scope that is not an instance is the caller's mistake: it was reported as
// draft/internal-error ("a fig-gen bug"), sending authors the wrong way.
test('a --scope that is not an instance is an argument error, not a fig-gen bug', { skip: !detected.available && 'verilator not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figgen-cli-'));
  try {
    const fixture = path.join(dir, 'rtl');
    fs.mkdirSync(fixture);
    fs.copyFileSync(path.join(root, 'tests', 'fixtures', 'rtl', 'iface', 'iface_top.sv'), path.join(fixture, 'iface_top.sv'));
    const netlist = await verilator.extract({ files: [path.join(fixture, 'iface_top.sv')], top: 'iface_top', work_dir: path.join(dir, 'w'), source_root: fixture });
    const n = path.join(dir, 'n.json');
    fs.writeFileSync(n, JSON.stringify(netlist));
    for (const args of [['--view', 'overview'], ['--type', 'microarch'], ['--view', 'block', '--style', 'rtl-datapath']]) {
      const r = cli(['draft', ...args, '--scope', 'no_such', '--netlist', n, '--out', path.join(dir, 'f.json')]);
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.stderr, /^error draft\/bad-argument: scope no_such is not an instance/m, args.join(' '));
      assert.match(r.stderr, /^ {2}fix: give --scope an instance path/m);
      assert.doesNotMatch(r.stderr, /internal-error|fig-gen bug/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Verilator 4.x has no --json-only: doctor called it available and check-rtl
// failed as internal-error. It is now unavailable, with the reason and fixes.
test('a Verilator without --json-only is reported as unsupported, not a fig-gen bug', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figgen-cli-'));
  try {
    const fake = path.join(dir, 'verilator');
    fs.writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do case "$a" in --json-only) echo "%Error: Invalid Option: --json-only" >&2; exit 1;; esac; done\necho "Verilator 4.028 2020-02-06 rev v4.026"\n');
    fs.chmodSync(fake, 0o755);
    fs.mkdirSync(path.join(dir, 'rtl'));
    fs.copyFileSync(path.join(root, 'tests', 'fixtures', 'rtl', 'iface', 'iface_top.sv'), path.join(dir, 'rtl', 'iface_top.sv'));
    const env = { ...process.env, FIGGEN_VERILATOR: fake };
    const run = (args) => spawnSync(process.execPath, [path.join(root, 'cli', 'fig-gen.mjs'), ...args], { encoding: 'utf8', env });
    const doctor = JSON.parse(run(['doctor']).stdout);
    assert.equal(doctor.checks.verilator.available, false);
    assert.match(doctor.checks.verilator.reason, /4\.028 has no --json-only/);
    const r = run(['check-rtl', '--top', 'iface_top', '--files', path.join(dir, 'rtl', 'iface_top.sv'), '--source-root', path.join(dir, 'rtl'), '--work-dir', path.join(dir, 'w'), '--out', path.join(dir, 'n.json')]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /^error rtl\/verilator-unavailable: /m);
    assert.match(r.stderr, /^ {2}fix: install a current Verilator 5 release/m);
    assert.doesNotMatch(r.stderr, /internal-error/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
