import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadSkin } from '../lib/render/datapath.mjs';
import { renderMicroarch } from '../lib/render/microarch.mjs';
import { validateSchema } from '../lib/validate.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// PicoSoC (open source, ISC) as an agent drew it, RTL references removed:
// links from chip blocks to off-chip blocks above the chip.
const doc = JSON.parse(fs.readFileSync(path.join(root, 'tests', 'fixtures', 'soc', 'offchip-channels.microarch.json'), 'utf8'));

// The layout reserves frame room for channels in the gap above the first chip
// row, but the chip boundary enclosed only links between members: it was drawn
// through an off-chip link's channel (region/wire-hugs-frame), which blocked
// delivery and which no figure edit could fix.
test('the chip boundary encloses the channels of links to off-chip blocks', async () => {
  assert.deepEqual(await validateSchema('microarch', doc), []);
  const skin = loadSkin();
  const r = await renderMicroarch(doc, { variant: '2col', widthPt: 515.5, maxHeightPt: 230.4, skin });
  assert.deepEqual(r.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code), []);
});

// An off-chip block attached straight to an on-chip bus kept the bar out of the
// chip boundary, though the bar's row lies between member rows: the boundary
// cut the bar label (geometry/text-on-line) and ran along the attachment
// (region/wire-hugs-frame).
test('a bar between chip rows stays inside the boundary when an off-chip block is attached', async () => {
  const attached = JSON.parse(fs.readFileSync(path.join(root, 'tests', 'fixtures', 'soc', 'offchip-attached-bus.microarch.json'), 'utf8'));
  assert.deepEqual(await validateSchema('microarch', attached), []);
  assert.ok(attached.attachments.some((a) => attached.blocks.find((b) => b.id === a.block)?.kind === 'offchip'), 'the fixture attaches an off-chip block');
  const r = await renderMicroarch(attached, { variant: '2col', widthPt: 515.5, maxHeightPt: 230.4, skin: loadSkin() });
  assert.deepEqual(r.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code), []);
});
