// Micro-architecture / SoC renderer (SPEC §7, CONVENTIONS §11).
// Deterministic row/bus layout: managers above their fabric bar,
// subordinates below, bridges chain fabrics downward, off-chip blocks in a
// row above the chip. Attachments are straight vertical drops with the
// arrowhead away from the manager. Links run in inter-row channels and a
// right-hand gutter inside the chip, so they never cross a block. Domain
// boundaries are drawn only where they discriminate (not for a single
// all-covering domain or an always-on domain) and are named in a legend.
// Monochrome, figma-safe.

import { formatHex, parseHex } from '../checks/memory-map.mjs';
import { el, num, pathD, printMetrics, serialize } from '../svg.mjs';
import { arrowHead, labelOf, loadSkin, outlineW, renderContext, text } from './datapath.mjs';
import { collinearOverlaps } from './connectivity.mjs';
import { geometryChecks } from './geometry.mjs';
import { LabelPlacer } from './labels.mjs';
import { hatchRect } from './gates.mjs';

// Link classes name skin tokens only (tokens.stroke.<width>, tokens.dash.<dash>):
// no stroke width, dash or arrow size is written in the renderer.
const LINK_STYLE = {
  data: { width: 'wire', dash: null, arrow: 'filled', legend: 'data' },
  control: { width: 'control', dash: 'control', arrow: 'filled', legend: 'control' },
  interrupt: { width: 'wire', dash: 'interrupt', arrow: 'filled', legend: 'interrupt' },
  dma: { width: 'emphasis', dash: null, arrow: 'double', legend: 'DMA' },
  sideband: { width: 'wire', dash: 'sideband', arrow: 'filled', legend: 'sideband' },
  clock: { width: 'wire', dash: null, arrow: 'none', legend: 'clock' },
  reset: { width: 'wire', dash: 'reset', arrow: 'none', legend: 'reset' },
  power: { width: 'wire', dash: 'power', arrow: 'none', legend: 'power' },
  // Point-to-point stream interface (valid/ready): solid with an open head, so it
  // reads apart from a data link (filled head) in grayscale.
  stream: { width: 'wire', dash: null, arrow: 'open', legend: 'stream (valid/ready)' },
};
const linkStroke = (t, ls) => t.stroke[ls.width] ?? t.stroke.wire;
const linkDash = (t, ls) => (ls.dash ? t.dash[ls.dash] : null);
const domainDash = (t, kind) => t.dash[`domain_${kind}`];
const boundaryStroke = (t) => t.stroke.boundary ?? t.stroke.wire;

// Links plus point-to-point interfaces (G13): an interface is routed like a
// link in its own `stream` class, never as a fabric bar.
export function allLinks(doc) {
  return [
    ...(doc.links || []),
    ...(doc.interfaces || []).map((i) => ({ id: i.id, from: i.from, to: i.to, class: 'stream', label: i.label ?? i.protocol, short_label: i.short_label, width: i.data_width, interface: true })),
  ];
}

const MOTIF_W = { systolic_array: 11, scratchpad: 9 };
const PIN_PITCH = 7;
// Trial palette, only used when meta.style.class_colors is set.
const CLASS_COLOR = { control: '#c2361b', interrupt: '#7a1fa2', clock: '#0b6b8f', reset: '#0b6b8f', sideband: '#6b6b6b' };

// One row per fabric (CONVENTIONS §11). Fabrics are ordered so that a fabric
// whose subordinate manages another fabric (a bridge, or any block that is
// subordinate on A and manager on B) comes before that fabric. Among
// independent fabrics, one with an off-chip manager comes first and one with
// off-chip subordinates last (document order otherwise). Fabric k's bar is a
// row of its own; its managers sit in the row above and its subordinates in
// the row below, which is also the manager row of fabric k+1, so a bar never
// shares a row with blocks or with another bar. Off-chip blocks take a row
// above everything (managers, unattached) or below everything (subordinates
// of the later fabrics), so they never sit inside a chip group. Empty rows
// are dropped.
export function assignRows(doc) {
  const attachments = doc.attachments || [];
  const blocks = doc.blocks || [];
  const fabrics = doc.fabrics || [];
  const offchip = new Set(blocks.filter((b) => b.kind === 'offchip').map((b) => b.id));
  const attOf = (id) => attachments.filter((a) => a.block === id);

  // No fabric was recognised -- a TileLink or custom-bus design, or any netlist
  // whose ports carry no s_/m_axi[ls]_ prefix. Without this branch `n` is 0, so
  // onChipRow() clamps every block to row 1 and the figure degenerates into one
  // row: 21 blocks and 46 links on a single line, 7.5:1, with every link routed
  // as a loop over and under it. Rank by longest path over the link graph
  // instead, so the structure is visible. Deterministic: ties keep document
  // order, and a cycle stops at the iteration cap rather than spinning.
  if (!fabrics.length && blocks.length) {
    const onchip = blocks.filter((b) => !offchip.has(b.id));
    const id2 = new Map(onchip.map((b, i) => [b.id, i]));
    const edges = allLinks(doc)
      .filter((l) => id2.has(l.from) && id2.has(l.to) && l.from !== l.to)
      .map((l) => [l.from, l.to]);
    const rank = new Map(onchip.map((b) => [b.id, 0]));
    for (let pass = 0; pass < onchip.length; pass += 1) {
      let moved = false;
      for (const [from, to] of edges) {
        const want = rank.get(from) + 1;
        if (want > rank.get(to)) { rank.set(to, want); moved = true; }
      }
      if (!moved) break;
    }
    // A rank wider than the cap is split into consecutive rows, so a flat graph
    // (every block at rank 0) still spreads instead of forming one long line.
    const CAP = 6;
    const byRank = new Map();
    for (const b of onchip) {
      const r = rank.get(b.id);
      if (!byRank.has(r)) byRank.set(r, []);
      byRank.get(r).push(b.id);
    }
    const blockRow = new Map();
    let row = offchip.size ? 1 : 0;
    for (const r of [...byRank.keys()].sort((a, b) => a - b)) {
      const members = byRank.get(r);
      for (let i = 0; i < members.length; i += CAP) {
        for (const id of members.slice(i, i + CAP)) blockRow.set(id, row);
        row += 1;
      }
    }
    const last = row;
    for (const b of blocks.filter((x) => offchip.has(x.id))) {
      const outs = allLinks(doc).filter((l) => l.from === b.id).length;
      const ins = allLinks(doc).filter((l) => l.to === b.id).length;
      blockRow.set(b.id, outs >= ins ? 0 : last);
    }
    const used = [...new Set(blockRow.values())].sort((a, b) => a - b);
    const compact = new Map(used.map((r, i) => [r, i]));
    return { fabricRow: new Map(), blockRow: new Map([...blockRow].map(([id, r]) => [id, compact.get(r)])), order: [] };
  }
  const index = new Map(fabrics.map((f, i) => [f.id, i]));
  const after = new Map(fabrics.map((f) => [f.id, new Set()]));
  for (const b of blocks) {
    const subs = attOf(b.id).filter((a) => a.role === 'subordinate' && index.has(a.fabric)).map((a) => a.fabric);
    const mgrs = attOf(b.id).filter((a) => a.role === 'manager' && index.has(a.fabric)).map((a) => a.fabric);
    for (const s of subs) for (const m of mgrs) if (s !== m) after.get(s).add(m);
  }
  const weight = (f) => {
    const on = attachments.filter((a) => a.fabric === f.id);
    if (on.some((a) => a.role === 'manager' && offchip.has(a.block))) return 0;
    return on.some((a) => a.role === 'subordinate' && offchip.has(a.block)) ? 2 : 1;
  };
  const indeg = new Map(fabrics.map((f) => [f.id, 0]));
  for (const set of after.values()) for (const g of set) indeg.set(g, indeg.get(g) + 1);
  const ready = fabrics.filter((f) => indeg.get(f.id) === 0);
  const order = [];
  while (ready.length) {
    ready.sort((x, y) => weight(x) - weight(y) || index.get(x.id) - index.get(y.id));
    const f = ready.shift();
    order.push(f.id);
    for (const g of after.get(f.id)) {
      indeg.set(g, indeg.get(g) - 1);
      if (indeg.get(g) === 0) ready.push(fabrics[index.get(g)]);
    }
  }
  for (const f of fabrics) if (!order.includes(f.id)) order.push(f.id); // a fabric cycle keeps document order
  const n = order.length;
  const k = new Map(order.map((id, i) => [id, i]));
  // Raw rows: 0 off-chip top; fabric i: managers 1+2i, bar 2+2i, subordinates 3+2i; 2n+2 off-chip bottom.
  const raw = { bar: (f) => 2 + 2 * k.get(f), mgr: (f) => 1 + 2 * k.get(f), sub: (f) => 3 + 2 * k.get(f) };
  const top = 0;
  const bottom = 2 * n + 2;
  const blockRaw = new Map();
  for (const b of blocks) {
    const mine = attOf(b.id).filter((a) => index.has(a.fabric));
    if (offchip.has(b.id)) {
      if (!mine.length) { blockRaw.set(b.id, top); continue; }
      // near the fabric it attaches to: the first half above the chip, the second half below
      const at = Math.min(...mine.map((a) => k.get(a.fabric)));
      blockRaw.set(b.id, n > 1 && at >= n / 2 ? bottom : top);
      continue;
    }
    const subs = mine.filter((a) => a.role === 'subordinate').map((a) => raw.sub(a.fabric));
    const mgrs = mine.filter((a) => a.role === 'manager').map((a) => raw.mgr(a.fabric));
    if (subs.length) blockRaw.set(b.id, Math.max(...subs));
    else if (mgrs.length) blockRaw.set(b.id, Math.min(...mgrs));
  }
  // Unattached on-chip blocks join the nearest on-chip row of the blocks they link to.
  const onChipRow = (r) => { const c = Math.min(Math.max(r, 1), 2 * n + 1); return c % 2 === 0 ? c + 1 : c; };
  const links = allLinks(doc);
  for (let pass = 0; pass < 2; pass += 1) {
    for (const b of blocks.filter((x) => !blockRaw.has(x.id) || (pass === 1 && blockRaw.get(x.id) === undefined))) {
      const linked = links.filter((l) => l.from === b.id || l.to === b.id).map((l) => (l.from === b.id ? l.to : l.from)).filter((id) => !offchip.has(id) && blockRaw.has(id)).map((id) => blockRaw.get(id));
      if (linked.length) blockRaw.set(b.id, onChipRow(Math.min(...linked)));
      else if (pass === 1) blockRaw.set(b.id, onChipRow(1));
    }
  }
  const used = [...new Set([...blockRaw.values(), ...order.map(raw.bar)])].sort((a, b) => a - b);
  const compact = new Map(used.map((r, i) => [r, i]));
  const fabricRow = new Map(order.map((f) => [f, compact.get(raw.bar(f))]));
  const blockRow = new Map([...blockRaw].map(([id, r]) => [id, compact.get(r)]));
  return { fabricRow, blockRow, order };
}

// Domains worth drawing: not always-on, not covering every on-chip block,
// and not the only domain of their kind.
export function drawnDomains(doc) {
  const onChip = doc.blocks.filter((b) => b.kind !== 'offchip').map((b) => b.id);
  const domains = doc.domains || [];
  return domains.filter((d) => {
    if (d.always_on) return false;
    if (onChip.every((id) => d.members.includes(id))) return false;
    return domains.filter((x) => x.kind === d.kind).length > 1 || d.members.length < onChip.length;
  });
}

// SoC blocks print their name only (CONVENTIONS §4.3, §11): the address window and
// sublabel lines appear only when the figure (meta.style.block_details) or the block
// (show_details) opts in. Addresses belong to the address-map table figure.
function blockLines(ctx, doc, b) {
  if (!(doc.meta?.style?.block_details === true || b.show_details === true)) return { title: labelOf(ctx, b, b.id) };
  const at = (doc.attachments || []).find((a) => a.block === b.id && a.role === 'subordinate' && a.address);
  let address;
  let addressEnd;
  if (at) {
    const base = parseHex(at.address.base);
    const last = at.address.size ? base + parseHex(at.address.size) - 1n : parseHex(at.address.end);
    // The window is always base–end: a base alone does not tell the reader how
    // large the region is. One line "0x4000_0000–0x4000_0FFF" when it fits (full
    // labels, or no wider than the block's title); otherwise two lines, each a
    // full address with its 0x prefix, so a narrow block stays one address wide.
    const one = `${formatHex(base)}–${formatHex(last)}`;
    if (ctx.mode !== 'short' || ctx.measure(one, ctx.t.font.secondary_pt) <= ctx.measure(labelOf(ctx, b, b.id), ctx.t.font.label_pt)) address = one;
    else { address = `${formatHex(base)}–`; addressEnd = formatHex(last); }
  }
  return { title: labelOf(ctx, b, b.id), sub: b.sublabel, address, addressEnd };
}

function layout(doc, skin, variant, mode) {
  const ctx = renderContext(doc, skin, variant, mode);
  const t = ctx.t;
  const L = t.font.label_pt;
  const S = t.font.secondary_pt;
  const blocks = doc.blocks;
  const links = allLinks(doc);
  const attachments = doc.attachments || [];
  const diagnostics = [];
  const { fabricRow, blockRow } = assignRows(doc);
  const domainsDrawn = drawnDomains(doc);

  const size = new Map();
  for (const b of blocks) {
    const lines = blockLines(ctx, doc, b);
    // Centred address lines keep a 3 pt margin instead of the title's 5 pt, so a
    // window written with two full addresses does not widen a narrow block.
    const addressW = Math.max(lines.address ? ctx.measure(lines.address, S) : 0, lines.addressEnd ? ctx.measure(lines.addressEnd, S) : 0);
    // A systolic array and a banked scratchpad carry a motif at the left edge
    // (Gemmini DAC'21 Fig. 1 draws the array as a grid of empty cells and the
    // scratchpad as stacked bank bars). Reserve the room so it never overlaps
    // the title.
    const motif = MOTIF_W[b.kind] ?? 0;
    // A block must be wide enough for the wires that land on it. Clamping the
    // pin offsets alone just packs them together, and then the arrowheads
    // overlap and parallel wires fall below the 4 pt rule. PIN_PITCH is the
    // channel pitch, which is what the wire-spacing checks expect.
    const pins = links.filter((l) => l.from === b.id || l.to === b.id).length;
    const pinW = pins > 1 ? pins * PIN_PITCH : 0;
    const w = motif + Math.max(34, pinW, ctx.measure(lines.title, L) + 10, lines.sub ? ctx.measure(lines.sub, S) + 10 : 0, addressW ? addressW + 6 : 0);
    const h = 8 + L + (lines.sub ? S + 2.5 : 0) + (lines.address ? S + 2.5 : 0) + (lines.addressEnd ? S + 2.5 : 0);
    size.set(b.id, { w, h, rep: b.replicate ? 6 : 0, lines });
  }
  const rowCount = Math.max(...[...blockRow.values(), ...fabricRow.values()]) + 1;
  const rowBlocks = Array.from({ length: rowCount }, () => []);
  for (const b of blocks) rowBlocks[blockRow.get(b.id)].push(b);
  // Within a row, document order crosses links arbitrarily: on a 14-block tile
  // with 43 links that is what fills the channels and stretches the rows. One
  // barycenter sweep down and one up -- the ordinary Sugiyama step -- puts each
  // block near the average position of what it connects to. Only when there is
  // no fabric: a fabric row has a fixed manager/subordinate meaning and its
  // order is already carried by the bar.
  if (!(doc.fabrics || []).length) {
    const pos = new Map();
    const setPos = (r) => rowBlocks[r].forEach((b, i) => pos.set(b.id, i));
    rowBlocks.forEach((_, r) => setPos(r));
    const neighbours = (id, dir) => links
      .filter((l) => (dir > 0 ? l.to === id : l.from === id))
      .map((l) => (dir > 0 ? l.from : l.to))
      .filter((o) => pos.has(o) && blockRow.get(o) === blockRow.get(id) - dir);
    const sweep = (order) => {
      for (const r of order) {
        const bary = new Map(rowBlocks[r].map((b, i) => {
          const ns = [...neighbours(b.id, r > 0 ? 1 : -1), ...neighbours(b.id, r > 0 ? -1 : 1)];
          return [b.id, ns.length ? ns.reduce((a, o) => a + pos.get(o), 0) / ns.length : i];
        }));
        rowBlocks[r] = rowBlocks[r]
          .map((b, i) => ({ b, i }))
          .sort((x, y) => bary.get(x.b.id) - bary.get(y.b.id) || x.i - y.i)
          .map((e) => e.b);
        setPos(r);
      }
    };
    const down = [...rowBlocks.keys()];
    sweep(down);
    sweep([...down].reverse());
    // Pipeline stages carry their own order, and it is the point of the figure:
    // a core drawn with WB left of EX is harder to read than one drawn with no
    // stages at all. Barycenter knows nothing about that, so reorder the stage
    // blocks among THEMSELVES within each row, leaving every other block's slot
    // untouched.
    const STAGE_RANK = ['if', 'ifetch', 'id', 'dec', 'decode', 'rr', 'ex', 'exe', 'execute', 'mem', 'ma', 'wb', 'com', 'ret'];
    const stageRank = (b) => {
      if (b.kind !== 'stage') return -1;
      const key = String(b.label || '').split(/\s+/)[0].toLowerCase();
      const i = STAGE_RANK.indexOf(key);
      return i < 0 ? -1 : i;
    };
    for (const r of rowBlocks.keys()) {
      const slots = rowBlocks[r].map((b, i) => ({ b, i })).filter((e) => stageRank(e.b) >= 0);
      if (slots.length < 2) continue;
      const ordered = slots.map((e) => e.b).sort((x, y) => stageRank(x) - stageRank(y));
      slots.forEach((e, k) => { rowBlocks[r][e.i] = ordered[k]; });
    }
  }
  const rowFabric = Array.from({ length: rowCount }, () => null);
  for (const [f, r] of fabricRow) {
    if (rowFabric[r] || rowBlocks[r].length) diagnostics.push({ code: 'render/row-conflict', severity: 'error', message: `fabric ${f} shares layout row ${r} with other content`, subject: { id: f }, evidence: {}, supportedFixes: ['connect independent fabrics through a bridge', 'split the figure'] });
    rowFabric[r] = f;
  }

  const gapX = 12;
  const rowWidth = rowBlocks.map((list) => list.reduce((a, b) => a + size.get(b.id).w + size.get(b.id).rep, 0) + gapX * Math.max(0, list.length - 1));
  const fabricLabel = new Map((doc.fabrics || []).map((f) => [f.id, labelOf(ctx, { ...f, label: f.label ?? f.protocol }, f.protocol)]));
  const innerW = Math.max(...rowWidth, ...[...fabricLabel.values()].map((l) => ctx.measure(l, S) + 40));
  const hasChip = (doc.groups || []).length > 0;
  const pad = 4 + domainsDrawn.length * 3 + (hasChip ? 5 : 0);

  const gapSlots = Array.from({ length: rowCount + 1 }, () => 0);
  // A block below its bar has its attachment arrow on the top edge, a block above it on the bottom edge.
  const takenTop = (id) => attachments.some((a) => a.block === id && fabricRow.has(a.fabric) && blockRow.get(id) > fabricRow.get(a.fabric));
  const takenBottom = (id) => attachments.some((a) => a.block === id && fabricRow.has(a.fabric) && blockRow.get(id) < fabricRow.get(a.fabric));
  const plans = links.map((l) => {
    const rs = blockRow.get(l.from);
    const rt = blockRow.get(l.to);
    if (rs === rt) {
      // In the channel above or below the row: the side where the target's edge
      // carries no bus attachment arrow, else the side with fewer channels.
      const canBelow = !takenBottom(l.to);
      const canAbove = !takenTop(l.to);
      const below = canBelow && (!canAbove || gapSlots[rs + 1] <= gapSlots[rs]) ? true : !canAbove;
      const g = below ? rs + 1 : rs;
      const slot = gapSlots[g]++;
      return { l, rs, rt, exitGap: g, entryGap: g, exitSlot: slot, entrySlot: slot, gutter: false, below };
    }
    const down = rt > rs;
    const rightmost = (id, r) => rowBlocks[r][rowBlocks[r].length - 1]?.id === id;
    // An edge that carries the block's bus attachment arrow is not used: a
    // rightmost block leaves or enters on its east side, straight into the
    // gutter, and books no channel.
    const sideExit = (down ? takenBottom(l.from) : takenTop(l.from)) && rightmost(l.from, rs);
    const sideEntry = (down ? takenTop(l.to) : takenBottom(l.to)) && rightmost(l.to, rt);
    const exitGap = down ? rs + 1 : rs;
    const entryGap = down ? rt : rt + 1;
    // Rows that touch share one inter-row channel (exitGap === entryGap), so the
    // link can cross in that channel. Sending it to the right-hand gutter instead
    // -- which is what every non-same-row link did -- costs a run out to the
    // gutter, down it, and back, for a hop between two blocks that are already
    // vertically adjacent. That is the bulk of the redundant wire in a tall
    // figure: on a 4-block Gemmini mesh, 5 of 6 links took the detour.
    if (exitGap === entryGap) {
      const slot = gapSlots[exitGap]++;
      return { l, rs, rt, exitGap, entryGap, exitSlot: slot, entrySlot: slot, gutter: false, adjacent: true, down };
    }
    const exitSlot = sideExit ? null : gapSlots[exitGap]++;
    const entrySlot = sideEntry ? null : gapSlots[entryGap]++;
    return { l, rs, rt, exitGap, entryGap, exitSlot, entrySlot, gutter: true, sideExit, sideEntry };
  });
  const gutterLinks = plans.filter((p) => p.gutter);
  gutterLinks.forEach((p, k) => { p.gutterIndex = k; });
  const channel = 5.5;
  const gutterW = gutterLinks.length ? 4 + gutterLinks.length * channel : 0;
  const chipLabelH = hasChip ? S + 4 : 0;

  const rowTop = [];
  const rowH = [];
  const gapTop = [];
  // Channels keep a full arrowhead plus 3 pt from every row edge they enter,
  // so no arrowhead meets another link's channel (arrowheads are never shortened).
  const edgeClear = t.arrow.length + 3;
  // A chip boundary drawn around channels next to a non-member row (a fabric
  // bar, an off-chip row) needs the dashed frame gap from the channels plus
  // 2 pt from that row: add what the arrow clearance does not already give.
  const frameRoom = Math.max(0, (t.route?.frame_gap_pt ?? 6) * 1.5 + 0.5 + 2 - edgeClear);
  const chipRows = new Set((doc.groups || []).filter((g) => g.style === 'chip' || g.style === undefined).flatMap((g) => g.members.map((id) => blockRow.get(id))));
  const gapExtraTop = Array.from({ length: rowCount + 1 }, (_, g) => (gapSlots[g] && chipRows.has(g) && !chipRows.has(g - 1) ? frameRoom : 0));
  const gapExtraBottom = Array.from({ length: rowCount + 1 }, (_, g) => (gapSlots[g] && chipRows.has(g - 1) && !chipRows.has(g) ? frameRoom : 0));
  const innerGap = (n, g) => (n ? 2 * edgeClear + (n - 1) * channel + gapExtraTop[g] + gapExtraBottom[g] : Math.max(9, t.arrow.length + 5));
  // The chip label row is reserved at the top only when the first row holds chip members.
  let y = pad + (chipRows.has(0) ? chipLabelH : 0);
  gapTop[0] = y;
  y += gapSlots[0] ? 3 + (gapSlots[0] - 1) * channel + edgeClear + gapExtraTop[0] : 0;
  for (let r = 0; r < rowCount; r += 1) {
    if (r > 0) {
      gapTop[r] = y;
      y += innerGap(gapSlots[r], r);
    }
    rowTop[r] = y;
    rowH[r] = rowFabric[r] ? 10 : Math.max(0, ...rowBlocks[r].map((b) => size.get(b.id).h + size.get(b.id).rep));
    y += rowH[r];
  }
  gapTop[rowCount] = y;
  y += gapSlots[rowCount] ? edgeClear + (gapSlots[rowCount] - 1) * channel + 3 + gapExtraBottom[rowCount] : 0;
  const contentBottom = y + pad;

  const left = pad;
  const pos = new Map();
  for (let r = 0; r < rowCount; r += 1) {
    let x = left + (innerW - rowWidth[r]) / 2;
    for (const b of rowBlocks[r]) {
      const s = size.get(b.id);
      pos.set(b.id, { x, y: rowTop[r] + (rowH[r] - s.h - s.rep), w: s.w, h: s.h, rep: s.rep, row: r });
      x += s.w + s.rep + gapX;
    }
  }
  const center = (id) => { const p = pos.get(id); return { cx: p.x + p.w / 2, top: p.y + p.rep, bottom: p.y + p.rep + p.h }; };

  const bars = new Map();
  for (const f of doc.fabrics || []) {
    const r = fabricRow.get(f.id);
    const xs = attachments.filter((a) => a.fabric === f.id).map((a) => center(a.block).cx);
    const labelW = ctx.measure(fabricLabel.get(f.id), S) + 10;
    let x0 = Math.min(...xs, left + innerW / 2) - 16;
    let x1 = Math.max(...xs, left + innerW / 2) + 16;
    if (x1 - x0 < labelW + 20) x1 = x0 + labelW + 20;
    x0 = Math.max(x0, left - 2);
    bars.set(f.id, { x0, x1, y0: rowTop[r], y1: rowTop[r] + 10 });
  }

  const used = new Map();
  // Pins were stepped outward from the centre without a bound: +s, -s, +2s, -2s,
  // ... so a narrow block with many links put its later wires OUTSIDE itself.
  // RocketTile's 35 pt `core` has eight links and step 5.8 pt, so from the
  // fourth on every endpoint landed off the block and the arrow hung in space.
  // Count the pins first and spread them across the usable width instead.
  const pinTotal = new Map();
  for (const q of plans) {
    pinTotal.set(q.l.from, (pinTotal.get(q.l.from) ?? 0) + 1);
    pinTotal.set(q.l.to, (pinTotal.get(q.l.to) ?? 0) + 1);
  }
  const offsetFor = (id) => {
    const k = used.get(id) ?? 0;
    used.set(id, k + 1);
    const w = pos.get(id).w;
    const n = pinTotal.get(id) ?? 1;
    const step = Math.min(7, w / 6);
    // The original stepping: +s, -s, +2s, -2s, ... It has no bound, so a narrow
    // block with many links put its later pins OUTSIDE itself and the wire ended
    // in mid-air (RocketTile's 35 pt `core`: eight links, step 5.8, half-width
    // 17.5 -- from the fourth pin on, every endpoint missed the block).
    const lim = Math.max(0, w / 2 - (t.arrow?.width ?? 3));
    if (step * Math.ceil(n / 2) <= lim) {
      return (k % 2 === 0 ? 1 : -1) * step * (Math.floor(k / 2) + 1);
    }
    // Only when the stepped layout would overflow: spread evenly instead, so the
    // pins stay on the block. Figures that already fit keep their exact geometry.
    if (n <= 1 || lim <= 0) return 0;
    const even = Math.min(step, (2 * lim) / (n - 1));
    return -((n - 1) * even) / 2 + k * even;
  };
  // Gutter channels outside a chip boundary keep the dashed frame gap from it (region/wire-hugs-frame).
  const frameClear = (t.route?.frame_gap_pt ?? 6) * 1.5 + 0.5;
  const gutterRight = left + innerW + 4 + (gutterW && hasChip ? 5 + frameClear : 0);
  const gutterX = (k) => gutterRight + 2 + k * channel;
  const chanY = (g, slot) => gapTop[g] + (g === 0 ? 3 : edgeClear) + gapExtraTop[g] + slot * channel;
  const sideUse = new Map();
  const routes = plans.map((p) => {
    const s = center(p.l.from);
    const d = center(p.l.to);
    const sx = s.cx + offsetFor(p.l.from);
    const tx = d.cx + offsetFor(p.l.to);
    if (!p.gutter) {
      const yc = chanY(p.exitGap, p.exitSlot);
      // Same row: both ends leave on the same side. Adjacent rows: the source
      // leaves towards the target and the target is entered from the other side.
      const srcEdge = p.adjacent ? (p.down ? s.bottom : s.top) : (p.below ? s.bottom : s.top);
      const dstEdge = p.adjacent ? (p.down ? d.top : d.bottom) : (p.below ? d.bottom : d.top);
      return { plan: p, pts: [{ x: sx, y: srcEdge }, { x: sx, y: yc }, { x: tx, y: yc }, { x: tx, y: dstEdge }] };
    }
    const down = p.rt > p.rs;
    const xg = gutterX(p.gutterIndex);
    // Side pins on the east edge: the middle first, then 3 pt steps either side.
    const sideY = (id) => {
      const q = pos.get(id);
      const k = sideUse.get(id) ?? 0;
      sideUse.set(id, k + 1);
      return q.y + q.rep + q.h / 2 + (k % 2 === 0 ? 1 : -1) * channel * Math.ceil(k / 2);
    };
    const east = (id) => { const q = pos.get(id); return q.x + q.w; };
    const yExit = p.sideExit ? null : chanY(p.exitGap, p.exitSlot);
    const yEntry = p.sideEntry ? null : chanY(p.entryGap, p.entrySlot);
    const head = p.sideExit
      ? (() => { const ym = sideY(p.l.from); return [{ x: east(p.l.from), y: ym }, { x: xg, y: ym }]; })()
      : [{ x: sx, y: down ? s.bottom : s.top }, { x: sx, y: yExit }, { x: xg, y: yExit }];
    const tail = p.sideEntry
      ? (() => { const ym = sideY(p.l.to); return [{ x: xg, y: ym }, { x: east(p.l.to), y: ym }]; })()
      : [{ x: xg, y: yEntry }, { x: tx, y: yEntry }, { x: tx, y: down ? d.top : d.bottom }];
    return { plan: p, sideEntry: p.sideEntry, pts: [...head, ...tail] };
  });

  const contentW = gutterRight + gutterW + pad;
  const legendItems = [];
  for (const d of domainsDrawn) legendItems.push({ label: `${d.kind} domain: ${d.label ?? d.id}`, dash: domainDash(t, d.kind), width: boundaryStroke(t), id: `domain-${d.id}` });
  const classes = [...new Set(links.map((l) => l.class))];
  if (classes.length > 1 || classes.some((c) => c !== 'data')) {
    for (const c of classes) {
      const ls = LINK_STYLE[c];
      legendItems.push({ label: ls.legend, dash: linkDash(t, ls), width: linkStroke(t, ls), arrow: ls.arrow, id: `class-${c}` });
    }
  }
  const legendRows = [];
  let lineW = 0;
  for (const item of legendItems) {
    const w = 21 + ctx.measure(item.label, S) + 12;
    if (!legendRows.length || lineW + w > contentW - 2 * pad) { legendRows.push([]); lineW = 0; }
    legendRows[legendRows.length - 1].push({ ...item, x: pad + lineW, w });
    lineW += w;
  }
  const legendTop = contentBottom + 2;
  const H = legendTop + legendRows.length * (S + 4) + (legendRows.length ? 2 : 0);

  // Channels in a gap that holds chip-boundary room (gapExtraTop/Bottom) are
  // meant to run INSIDE the boundary, the room keeping the frame gap from the
  // non-member row beyond. The boundary must then enclose them, links to
  // off-chip blocks included; otherwise it is drawn through the channel and a
  // link runs along its edge (region/wire-hugs-frame), which no author edit
  // can fix.
  const gapEnd = (g) => (g < rowCount ? rowTop[g] : contentBottom - pad);
  const chipChannelYs = routes.flatMap((r) => r.pts.map((q) => q.y))
    .filter((v) => [...gapTop.keys()].some((g) => (gapExtraTop[g] || gapExtraBottom[g]) && v > gapTop[g] && v < gapEnd(g)));

  return { ctx, diagnostics, pos, size, bars, routes, fabricLabel, rowBlocks, legendRows, legendTop, contentW, H, pad, chipLabelH, gutterRight, gutterW, domainsDrawn, chipChannelYs };
}

export async function renderMicroarch(doc, { variant = '2col', widthPt, maxHeightPt, minFontPt = 6, minStrokePt = 0.5, name = 'figure', skin } = {}) {
  skin = skin ?? loadSkin(doc.meta?.style?.skin);
  let lay = layout(doc, skin, variant, 'full');
  let labels = 'full';
  if (widthPt && lay.contentW > widthPt) {
    lay = layout(doc, skin, variant, 'short');
    labels = 'short';
  }
  const { ctx, pos, size, bars, routes, fabricLabel, legendRows, legendTop, contentW, H, chipLabelH, gutterRight, gutterW, domainsDrawn, chipChannelYs } = lay;
  const diagnostics = [...lay.diagnostics];
  const t = ctx.t;
  const L = t.font.label_pt;
  const S = t.font.secondary_pt;
  if (labels === 'short') diagnostics.push({ code: 'print/label-fallback', severity: 'info', message: `${variant}: short labels used to fit ${widthPt} pt`, subject: { variant }, evidence: {}, supportedFixes: [] });
  if (widthPt && contentW > widthPt + 0.01) diagnostics.push({ code: 'print/width-overflow', severity: 'error', message: `${variant}: content ${num(contentW)} pt exceeds column ${num(widthPt)} pt`, subject: { variant }, evidence: {}, supportedFixes: ['add short_label to wide blocks', 'drop this variant for this figure'] });
  const W = Math.max(widthPt ?? contentW, contentW);
  const ox = Math.max(0, (W - contentW) / 2);
  const X = (x) => x + ox;
  const placer = new LabelPlacer(ctx.font);

  const blockGroups = doc.blocks.map((b) => {
    const p = pos.get(b.id);
    const { lines } = size.get(b.id);
    // Match the datapath house style used by the RS reference: state/register
    // banks are gray, while memories are white with an explicit diagonal
    // hatch. The two textures remain distinguishable after monochrome print or
    // rasterisation and survive Figma import without SVG <pattern> elements.
    const fillKey = b.kind === 'register_file' ? 'storage' : b.kind === 'offchip' ? 'offchip' : 'logic';
    const x = X(p.x);
    const y = p.y + p.rep;
    const children = [];
    if (p.rep) {
      children.push(el('rect', { id: `block-${b.id}-stack2`, x: x + 6, y: p.y, width: p.w, height: p.h, fill: t.fill[fillKey], stroke: t.ink, 'stroke-width': outlineW(t, b.kind) }));
      children.push(el('rect', { id: `block-${b.id}-stack1`, x: x + 3, y: p.y + 3, width: p.w, height: p.h, fill: t.fill[fillKey], stroke: t.ink, 'stroke-width': outlineW(t, b.kind) }));
    }
    children.push(el('rect', { id: `block-${b.id}-body`, x, y, width: p.w, height: p.h, fill: t.fill[fillKey], stroke: t.ink, 'stroke-width': b.emphasis ? (t.stroke.emphasis ?? outlineW(t, b.kind)) : outlineW(t, b.kind) }));
    if (b.kind === 'memory') {
      const h = ctx.skin.symbols.blackbox;
      children.push(hatchRect({ x: x + 0.8, y: y + 0.8, w: p.w - 1.6, h: p.h - 1.6, spacing: h.hatch_spacing, stroke: h.hatch_stroke, color: h.hatch_color, id: `block-${b.id}-hatch` }));
    }
    // A register bank carries the standard clocked-element marker: a small
    // triangle on the left edge. Without it a bank of flops is drawn as a plain
    // rectangle, indistinguishable from combinational logic.
    // Systolic array: a grid of empty cells, abbreviated. The true dimensions are
    // in the sublabel ("16x16 PEs"), never implied by the cell count.
    if (b.kind === 'systolic_array') {
      const n = 3, cell = 2, gap = 1.2;
      const gw = n * cell + (n - 1) * gap;
      const gx = x + 3, gy = y + (p.h - gw) / 2;
      for (let r = 0; r < n; r += 1) {
        for (let c = 0; c < n; c += 1) {
          children.push(el('rect', { x: num(gx + c * (cell + gap)), y: num(gy + r * (cell + gap)), width: cell, height: cell, fill: 'none', stroke: t.ink, 'stroke-width': t.stroke.wire }));
        }
      }
    }
    // Banked scratchpad: stacked bank bars with a gap standing for the ellipsis
    // between Bank 0 and Bank K.
    if (b.kind === 'scratchpad') {
      const bw = 7.5, bh = 1.5, gap = 2.0;
      const bx = x + 3, by = y + (p.h - (3 * bh + 2 * gap)) / 2;
      for (let i = 0; i < 3; i += 1) {
        children.push(el('rect', { x: num(bx), y: num(by + i * (bh + gap)), width: bw, height: bh, fill: 'none', stroke: t.ink, 'stroke-width': t.stroke.wire }));
      }
    }
    // Crossbar: a box with an inscribed X. Dally & Towles Fig. 6.3 states this
    // as the symbol; the short shoulders at each edge are what make it read as
    // two crossing paths rather than a decorative X.
    if (b.kind === 'router') {
      const sh = Math.min(3, p.w * 0.12), yt = y + p.h * 0.28, yb = y + p.h * 0.72;
      const xl = x + 1.5, xr = x + p.w - 1.5;
      const pen = { fill: 'none', stroke: t.ink, 'stroke-width': t.stroke.wire };
      children.push(el('path', { d: `M${num(xl)} ${num(yt)} L${num(xl + sh)} ${num(yt)} L${num(xr - sh)} ${num(yb)} L${num(xr)} ${num(yb)}`, ...pen }));
      children.push(el('path', { d: `M${num(xl)} ${num(yb)} L${num(xl + sh)} ${num(yb)} L${num(xr - sh)} ${num(yt)} L${num(xr)} ${num(yt)}`, ...pen }));
    }
    if (b.kind === 'register_file') {
      const th = Math.min(7, p.h / 3);
      children.push(el('path', { d: `M${num(x)} ${num(y + p.h / 2 - th / 2)} L${num(x + th * 0.7)} ${num(y + p.h / 2)} L${num(x)} ${num(y + p.h / 2 + th / 2)} Z`, fill: 'none', stroke: t.ink, 'stroke-width': t.stroke.wire }));
    }
    let cy = y + 4 + ctx.font.ascent * L;
    const mot = MOTIF_W[b.kind] ?? 0;
    const centered = (s, sz) => x + mot + (p.w - mot - ctx.measure(s, sz)) / 2;
    children.push(text(ctx, lines.title, centered(lines.title, L), cy, 'label', `block-${b.id}-title`));
    if (lines.sub) { cy += S + 2.5; children.push(text(ctx, lines.sub, centered(lines.sub, S), cy, 'secondary', `block-${b.id}-sub`)); }
    if (lines.address) { cy += S + 2.5; children.push(text(ctx, lines.address, centered(lines.address, S), cy, 'secondary', `block-${b.id}-addr`)); }
    if (lines.addressEnd) { cy += S + 2.5; children.push(text(ctx, lines.addressEnd, centered(lines.addressEnd, S), cy, 'secondary', `block-${b.id}-addr-end`)); }
    if (b.replicate) {
      const label = `×${b.replicate.count}`;
      children.push(text(ctx, label, x + p.w - ctx.measure(label, S) - 2, y + p.h - 2.5, 'secondary', `block-${b.id}-count`));
    }
    placer.addRect({ x0: x, y0: p.y, x1: x + p.w + p.rep, y1: p.y + p.h + p.rep });
    return el('g', { id: `block-${b.id}` }, children);
  });

  // Attachment arrow between a block and its bar, on whichever side of the bar
  // the block sits; the head points away from the manager.
  const attachmentGeom = (a) => {
    const p = pos.get(a.block);
    const bar = bars.get(a.fabric);
    const cx = X(p.x + p.w / 2);
    const above = p.y + p.rep + p.h <= bar.y0 + 0.01;
    const blockEdge = above ? p.y + p.rep + p.h : p.y + p.rep;
    const barEdge = above ? bar.y0 : bar.y1;
    return a.role === 'manager' ? { cx, from: { x: cx, y: blockEdge }, to: { x: cx, y: barEdge } } : { cx, from: { x: cx, y: barEdge }, to: { x: cx, y: blockEdge } };
  };
  // A bar label sits on its bar clear of every attachment arrow and link that
  // crosses the bar's row; when no gap fits, the bar grows to the right.
  const verticalsThrough = (y0, y1) => [
    ...(doc.attachments || []).map((a) => { const g = attachmentGeom(a); return { x: g.cx, y0: Math.min(g.from.y, g.to.y), y1: Math.max(g.from.y, g.to.y), hw: t.arrow.width / 2 + 1.5 }; }),
    ...routes.flatMap((r) => r.pts.slice(1).map((b, i) => ({ a: r.pts[i], b })).filter((s) => Math.abs(s.a.x - s.b.x) < 0.01).map((s) => ({ x: X(s.a.x), y0: Math.min(s.a.y, s.b.y), y1: Math.max(s.a.y, s.b.y), hw: 1.5 }))),
  ].filter((v) => v.y0 < y1 - 0.01 && v.y1 > y0 + 0.01);
  const fabricGroups = (doc.fabrics || []).map((f) => {
    const bar = bars.get(f.id);
    const label = fabricLabel.get(f.id);
    const lw = ctx.measure(label, S);
    const blocked = verticalsThrough(bar.y0, bar.y1).map((v) => [v.x - v.hw, v.x + v.hw]);
    const clear = (x) => blocked.every(([a, b]) => x + lw + 1 < a || x - 1 > b);
    let lx = null;
    for (let x = X(bar.x0) + 4; x + lw <= X(bar.x1) - 4; x += 1) if (clear(x)) { lx = x; break; }
    if (lx === null) {
      lx = Math.max(X(bar.x0) + 4, ...blocked.filter(([a]) => a <= X(bar.x1)).map(([, b]) => b + 2));
      bar.x1 = Math.max(bar.x1, lx - ox + lw + 4);
    }
    placer.addRect({ x0: X(bar.x0), y0: bar.y0, x1: X(bar.x1), y1: bar.y1 });
    return el('g', { id: `fabric-${f.id}` }, [
      el('rect', { id: `fabric-${f.id}-body`, x: X(bar.x0), y: bar.y0, width: bar.x1 - bar.x0, height: bar.y1 - bar.y0, fill: t.fill.bar, stroke: 'none' }),
      text(ctx, label, lx, bar.y0 + 5 + ctx.base(S), 'secondary', `fabric-${f.id}-label`),
    ]);
  });

  const attachmentGroups = (doc.attachments || []).map((a) => {
    const { from, to } = attachmentGeom(a);
    const dir = Math.sign(to.y - from.y) || 1;
    placer.addPolyline([from, to], t.stroke.wire);
    return el('g', { id: `att-${a.id}` }, [
      el('path', { id: `att-${a.id}-seg0`, d: pathD([from, { x: to.x, y: to.y - dir * t.arrow.length }]), fill: 'none', stroke: t.ink, 'stroke-width': t.stroke.wire }),
      arrowHead(t, `att-${a.id}-arrow`, to, 0, dir, t.ink),
    ]);
  });
  // Arrowheads and the last stretch of each attachment arrow are label obstacles.
  for (const a of doc.attachments || []) {
    const { cx, to } = attachmentGeom(a);
    placer.addRect({ x0: cx - t.arrow.width / 2 - 1.5, x1: cx + t.arrow.width / 2 + 1.5, y0: to.y - 9.5, y1: to.y + 9.5 });
  }

  const linkGroups = [];
  const linkLabels = [];
  // Off-page connectors for microarch. The datapath renderer has had these since
  // the start ("draw long feedback/return nets with named off-page connectors"),
  // but the microarch renderer never did, so a link that skips rows was always
  // drawn as a full detour through the gutter no matter how far it went. A link
  // spanning CONNECTOR_ROWS or more rows becomes a tag at each end carrying the
  // other end's name. Opt out with meta.style.connectors = false.
  // Row span is the wrong test: a two-row hop between vertically adjacent blocks
  // is short, and replacing it loses a path the reader could have followed. What
  // earns a tag is a DETOUR -- a routed length far longer than the straight line
  // between the two ends -- and only when it is long in absolute terms too.
  // Scale to the figure, not to absolute points: what counts as a long wire in a
  // 450 pt figure is not what counts in a 2000 pt one. A tag is earned when the
  // routed path is longer than the figure's own diagonal AND it is a real
  // detour (well over the straight-line distance between its ends).
  // Measure how far apart the two ENDS are, not how long the routing made the
  // wire. Every gutter link is long -- they all detour to the same right-hand
  // gutter -- so a length test replaced nearly every link and the short paths
  // vanished with the long ones. Distance between the endpoints is what says
  // "these two blocks are far apart, a wire across the whole figure helps
  // nobody"; a nearby pair keeps its drawn wire.
  const CONNECTOR_REACH = 0.25;
  const connectorsOn = doc.meta?.style?.connectors !== false;
  const shortOf = (id) => {
    const b = doc.blocks.find((q) => q.id === id);
    return (b?.short_label || b?.label || id).slice(0, 14);
  };
  let connectorised = 0;
  for (const { plan, pts: raw } of routes) {
    const l = plan.l;
    const routeLen = raw.reduce((acc, q, i) => (i ? acc + Math.hypot(X(q.x) - X(raw[i - 1].x), q.y - raw[i - 1].y) : 0), 0);
    const direct = Math.hypot(X(raw[raw.length - 1].x) - X(raw[0].x), raw[raw.length - 1].y - raw[0].y) || 1;
    if (connectorsOn && plan.gutter && direct >= CONNECTOR_REACH * Math.hypot(W, H)) {
      // Use the route's own endpoints: the geometry helpers live in the layout
      // scope, and re-deriving pin positions here would risk disagreeing with
      // the path that was actually planned.
      const ls2 = LINK_STYLE[l.class];
      const ink2 = CLASS_COLOR[l.class] && doc.meta?.style?.class_colors ? CLASS_COLOR[l.class] : t.ink;
      const w2 = linkStroke(t, ls2);
      const d2 = linkDash(t, ls2);
      const st2 = { fill: 'none', stroke: ink2, 'stroke-width': w2, ...(d2 ? { 'stroke-dasharray': d2.join(' ') } : {}) };
      const P = raw.map((q) => ({ x: X(q.x), y: q.y }));
      // The stub must be longer than the arrowhead, or the pulled-back line
      // degenerates to a sliver inside the head's own box and trips the check.
      const stub = t.arrow.length + 6;
      const unit = (a, b) => { const L2 = Math.hypot(b.x - a.x, b.y - a.y) || 1; return { x: (b.x - a.x) / L2, y: (b.y - a.y) / L2 }; };
      const u0 = unit(P[0], P[1]);
      const un = unit(P[P.length - 2], P[P.length - 1]);
      const a0 = P[0];
      const a1 = { x: a0.x + u0.x * stub, y: a0.y + u0.y * stub };
      const b1 = P[P.length - 1];
      const b0 = { x: b1.x - un.x * stub, y: b1.y - un.y * stub };
      // Pull the stub back before the arrowhead, as the routed path does, so the
      // head does not sit on top of its own line or a neighbour's.
      const back2 = t.arrow.length;
      const bStop = { x: b1.x - un.x * back2, y: b1.y - un.y * back2 };
      const kids = [
        el('path', { id: `link-${l.id}-seg0`, d: pathD([a0, a1]), ...st2 }),
        el('path', { id: `link-${l.id}-seg1`, d: pathD([b0, bStop]), ...st2 }),
        arrowHead(t, `link-${l.id}-arrow`, b1, un.x, un.y, ink2),
      ];
      linkGroups.push({ l, children: kids, pts: [a0, a1] });
      linkLabels.push({ l, label: shortOf(l.to), pts: [a0, a1] });
      linkLabels.push({ l, label: shortOf(l.from), pts: [b0, b1] });
      placer.addPolyline([a0, a1], w2); placer.addPolyline([b0, b1], w2);
      connectorised += 1;
      continue;
    }
    const pts = raw.map((q) => ({ x: X(q.x), y: q.y }));
    const ls = LINK_STYLE[l.class];
    const strokeW = linkStroke(t, ls);
    const dash = linkDash(t, ls);
    // TRIAL, opt-in via meta.style.class_colors. Off by default: the papers this
    // vocabulary follows use colour for GROUPING (Saturn's execution window,
    // TPU's MXU body), never for signal class, and a coloured figure loses that
    // channel and does not survive mono printing.
    const ink = CLASS_COLOR[l.class] && doc.meta?.style?.class_colors ? CLASS_COLOR[l.class] : t.ink;
    const style = { fill: 'none', stroke: ink, 'stroke-width': strokeW, 'stroke-linejoin': 'miter', ...(dash ? { 'stroke-dasharray': dash.join(' ') } : {}) };
    const last = pts[pts.length - 1];
    const prev = pts[pts.length - 2];
    const len = Math.hypot(last.x - prev.x, last.y - prev.y) || 1;
    const ux = (last.x - prev.x) / len;
    const uy = (last.y - prev.y) / len;
    const draw = pts.map((q) => ({ ...q }));
    const children = [];
    if (ls.arrow !== 'none') {
      const back = ls.arrow === 'open' ? 0 : ls.arrow === 'double' ? t.arrow.length * 1.8 : t.arrow.length;
      draw[draw.length - 1] = { x: last.x - ux * back, y: last.y - uy * back };
      children.push(arrowHead(t, `link-${l.id}-arrow`, last, ux, uy, ink, { open: ls.arrow === 'open' }));
      if (ls.arrow === 'double') children.push(arrowHead(t, `link-${l.id}-arrow2`, { x: last.x - ux * t.arrow.length * 0.9, y: last.y - uy * t.arrow.length * 0.9 }, ux, uy, t.ink));
    }
    children.unshift(el('path', { id: `link-${l.id}-seg0`, d: pathD(draw), ...style }));
    placer.addPolyline(pts, strokeW);
    if (ls.arrow !== 'none') placer.addRect({ x0: Math.min(last.x, last.x - ux * 9) - 3, x1: Math.max(last.x, last.x - ux * 9) + 3, y0: Math.min(last.y, last.y - uy * 9) - 3, y1: Math.max(last.y, last.y - uy * 9) + 3 });
    linkGroups.push({ l, children, pts });
    const label = l.irq !== undefined ? `${labelOf(ctx, l, 'irq')} ${l.irq}` : (l.label ? labelOf(ctx, l, l.label) : null);
    if (label) linkLabels.push({ l, label, pts });
  }

  if (connectorised) diagnostics.push({ code: 'route/connectors', severity: 'info', message: `${connectorised} link${connectorised > 1 ? 's' : ''} whose ends are more than ${Math.round(CONNECTOR_REACH * 100)}% of the figure apart drawn as named off-page connectors instead of routed wires`, subject: {}, evidence: { count: connectorised } });

  // boundaries before labels, so labels avoid the outlines too
  const boundaryGroups = [];
  const runs = (members) => {
    const set = new Set(members);
    const out = [];
    for (const row of lay.rowBlocks) {
      let cur = [];
      for (const b of row) {
        if (set.has(b.id)) cur.push(b.id);
        else if (cur.length) { out.push(cur); cur = []; }
      }
      if (cur.length) out.push(cur);
    }
    return out;
  };
  const boxFor = (ids, padBox) => {
    const ps = ids.map((id) => pos.get(id));
    return { x0: X(Math.min(...ps.map((p) => p.x))) - padBox, y0: Math.min(...ps.map((p) => p.y)) - padBox, x1: X(Math.max(...ps.map((p) => p.x + p.w + p.rep))) + padBox, y1: Math.max(...ps.map((p) => p.y + p.h + p.rep)) + padBox };
  };
  const outline = (box, attrs) => {
    placer.addPolyline([{ x: box.x0, y: box.y0 }, { x: box.x1, y: box.y0 }, { x: box.x1, y: box.y1 }, { x: box.x0, y: box.y1 }, { x: box.x0, y: box.y0 }], boundaryStroke(t));
    return el('rect', { x: box.x0, y: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0, fill: 'none', stroke: t.ink, ...attrs });
  };
  const domainBoxes = new Map();
  // Every drawn boundary box with the blocks it must hold, for the shared frame checks.
  const frameList = [];
  domainsDrawn.forEach((d, i) => {
    const domainRuns = runs(d.members);
    const boxes = domainRuns.map((ids) => boxFor(ids, 3 + 3 * i));
    domainBoxes.set(d.id, boxes);
    boxes.forEach((box, k) => frameList.push({ id: `domain-${d.id}-outline${k}`, ...box, members: new Set(domainRuns[k]) }));
    const domainAttrs = { rx: 2, 'stroke-width': boundaryStroke(t), 'stroke-dasharray': domainDash(t, d.kind).join(' ') };
    boundaryGroups.push(el('g', { id: `domain-${d.id}` }, boxes.map((box, k) => { const r = outline(box, domainAttrs); r.attrs = { id: `domain-${d.id}-outline${k}`, ...r.attrs }; return r; })));
  });
  for (const g of doc.groups || []) {
    const memberSet = new Set(g.members);
    const clean = doc.blocks.every((b) => memberSet.has(b.id) || b.kind === 'offchip');
    const chipPad = 5 + 3 * domainsDrawn.length;
    let boxes;
    if (clean) {
      const ps = g.members.map((id) => pos.get(id));
      // A bar is inside the boundary when every block on it is a member, or when
      // its row lies between member rows: the boundary spans that row anyway,
      // so a bar left out would stick through it (an off-chip block attached
      // straight to an on-chip bus: geometry/text-on-line on the bar label,
      // region/wire-hugs-frame on the attachment).
      const memberTop = Math.min(...ps.map((p) => p.y));
      const memberBottom = Math.max(...ps.map((p) => p.y + p.h + p.rep));
      const barsIn = (doc.fabrics || []).filter((f) => {
        const bar = bars.get(f.id);
        return (doc.attachments || []).filter((a) => a.fabric === f.id).every((a) => memberSet.has(a.block)) || (bar && bar.y0 > memberTop && bar.y1 < memberBottom);
      }).map((f) => bars.get(f.id));
      const gutterLinksInside = routes.some((r) => r.plan.gutter && memberSet.has(r.plan.l.from) && memberSet.has(r.plan.l.to));
      // Links between members stay inside the boundary, channels included.
      const internalYs = [...routes.filter((r) => memberSet.has(r.plan.l.from) && memberSet.has(r.plan.l.to)).flatMap((r) => r.pts.map((q) => q.y)), ...chipChannelYs];
      const clearFrame = (t.route?.frame_gap_pt ?? 6) * 1.5 + 0.5;
      boxes = [{
        x0: X(Math.min(...ps.map((p) => p.x), ...barsIn.map((b) => b.x0))) - chipPad,
        y0: Math.min(Math.min(...ps.map((p) => p.y)) - chipPad - chipLabelH, ...internalYs.map((v) => v - clearFrame)),
        x1: Math.max(X(Math.max(...ps.map((p) => p.x + p.w + p.rep), ...barsIn.map((b) => b.x1))) + chipPad, gutterLinksInside ? X(gutterRight + gutterW) + 2 : 0),
        y1: Math.max(Math.max(...ps.map((p) => p.y + p.h + p.rep)) + chipPad, ...internalYs.map((v) => v + clearFrame)),
      }];
    } else {
      boxes = runs(g.members).map((ids) => boxFor(ids, chipPad));
    }
    const boxMembers = clean ? [g.members] : runs(g.members);
    boxes.forEach((box, k) => frameList.push({ id: `group-${g.id}-outline${k}`, ...box, members: new Set(boxMembers[k]) }));
    const children = boxes.map((box, k) => { const r = outline(box, { rx: 3, 'stroke-width': boundaryStroke(t), 'stroke-dasharray': t.dash.boundary.join(' ') }); r.attrs = { id: `group-${g.id}-outline${k}`, ...r.attrs }; return r; });
    if (g.label) {
      // Inside the top edge, clear of every wire and arrow crossing it; else inside the bottom edge.
      const b0 = boxes[0];
      const lw = ctx.measure(g.label, S);
      const candidates = [];
      for (const ly of [b0.y0 + S + 1.5, b0.y1 - 2.5]) for (let lx = b0.x0 + 3; lx + lw <= b0.x1 - 3; lx += 2) candidates.push({ x: lx, y: ly });
      const spot = placer.place(g.label, S, candidates) ?? { x: b0.x0 + 3, y: b0.y0 + S + 1.5 };
      children.push(text(ctx, g.label, spot.x, spot.y, 'secondary', `group-${g.id}-label`));
    }
    boundaryGroups.push(el('g', { id: `group-${g.id}` }, children));
    for (const b of doc.blocks.filter((x) => x.kind === 'offchip')) {
      const p = pos.get(b.id);
      for (const box of boxes) {
        if (X(p.x) < box.x1 && X(p.x + p.w) > box.x0 && p.y < box.y1 && p.y + p.h > box.y0) diagnostics.push({ code: 'geometry/offchip-inside-boundary', severity: 'error', message: `off-chip block ${b.id} overlaps boundary of group ${g.id}`, subject: { id: b.id }, evidence: {}, supportedFixes: ['remove the block from the chip group'] });
      }
    }
  }

  for (const { l, label, pts } of linkLabels) {
    const lw = ctx.measure(label, S);
    const candidates = [];
    for (let k = pts.length - 1; k >= 1; k -= 1) {
      const a = pts[k - 1];
      const b = pts[k];
      if (Math.abs(a.y - b.y) < 0.01) {
        const x0 = Math.min(a.x, b.x);
        const x1 = Math.max(a.x, b.x);
        for (const x of [x0 + 3, x1 - lw - 3, (x0 + x1 - lw) / 2]) candidates.push({ x, y: a.y - 1.8 }, { x, y: a.y + 1.8 + ctx.font.ascent * S });
      } else {
        const my = (a.y + b.y) / 2 + ctx.base(S);
        candidates.push({ x: a.x + 2.5, y: my }, { x: a.x - 2.5 - lw, y: my });
      }
    }
    const spot = placer.place(label, S, candidates);
    const group = linkGroups.find((g) => g.l.id === l.id);
    if (spot) group.children.push(text(ctx, label, spot.x, spot.y, 'secondary', `link-${l.id}-label`));
    else diagnostics.push({ code: 'print/link-label-omitted', severity: 'warning', message: `${variant}: no free spot for label '${label}' on link ${l.id}`, subject: { id: l.id }, evidence: {}, supportedFixes: ['shorten the label', 'use the 2col variant'] });
  }

  for (const c of doc.crossings || []) {
    if (!c.link) continue;
    const g = linkGroups.find((x) => x.l.id === c.link);
    const boxes = [...(domainBoxes.get(c.to) || []), ...(domainBoxes.get(c.from) || [])];
    for (const box of boxes) {
      const hit = crossingPoint(g.pts, box);
      if (hit) {
        g.children.push(el('path', { id: `link-${c.link}-crossing`, d: hit.horizontal ? `M${num(hit.x - 1.5)} ${num(hit.y - 3)} L${num(hit.x - 1.5)} ${num(hit.y + 3)} M${num(hit.x + 1.5)} ${num(hit.y - 3)} L${num(hit.x + 1.5)} ${num(hit.y + 3)}` : `M${num(hit.x - 3)} ${num(hit.y - 1.5)} L${num(hit.x + 3)} ${num(hit.y - 1.5)} M${num(hit.x - 3)} ${num(hit.y + 1.5)} L${num(hit.x + 3)} ${num(hit.y + 1.5)}`, fill: 'none', stroke: t.ink, 'stroke-width': t.stroke.wire }));
        break;
      }
    }
  }

  const legendChildren = legendRows.flatMap((row, r) => row.flatMap((item) => {
    const y = legendTop + r * (S + 4) + S / 2 + 1;
    // A link-class sample carries its arrowhead (filled or open), so data and stream differ in the legend too.
    const headed = item.arrow && item.arrow !== 'none';
    const tip = { x: X(item.x + 16), y };
    const lineEnd = headed && item.arrow !== 'open' ? tip.x - t.arrow.length : tip.x;
    return [
      el('path', { id: `legend-${item.id}-sample`, d: `M${num(X(item.x))} ${num(y)} L${num(lineEnd)} ${num(y)}`, fill: 'none', stroke: t.ink, 'stroke-width': item.width, ...(item.dash ? { 'stroke-dasharray': item.dash.join(' ') } : {}) }),
      ...(headed ? [arrowHead(t, `legend-${item.id}-head`, tip, 1, 0, t.ink, { open: item.arrow === 'open' })] : []),
      text(ctx, item.label, X(item.x + 21), y + ctx.base(S), 'secondary', `legend-${item.id}-label`),
    ];
  }));

  const svgTree = el('svg', { xmlns: 'http://www.w3.org/2000/svg', id: `fig-${name}-${variant}`, width: `${num(W)}pt`, height: `${num(H)}pt`, viewBox: `0 0 ${num(W)} ${num(H)}` }, [
    el('g', { id: 'frame' }, [el('rect', { x: 0, y: 0, width: W, height: H, fill: t.background, stroke: 'none' })]),
    el('g', { id: 'boundaries' }, boundaryGroups),
    el('g', { id: 'attachments' }, attachmentGroups),
    el('g', { id: 'links' }, linkGroups.map((g) => el('g', { id: `link-${g.l.id}` }, g.children))),
    el('g', { id: 'fabrics' }, fabricGroups),
    el('g', { id: 'blocks' }, blockGroups),
    ...(legendChildren.length ? [el('g', { id: 'legend' }, legendChildren)] : []),
  ]);

  // Group and domain boundaries follow the region-frame rules: they hold exactly
  // their blocks (an off-chip block never sits inside a chip boundary), and no
  // wire runs along them (region/frame-*, region/wire-hugs-frame).
  const blockRects = doc.blocks.map((b) => { const p = pos.get(b.id); return { id: b.id, x0: X(p.x), y0: p.y, x1: X(p.x + p.w + p.rep), y1: p.y + p.h + p.rep }; });
  diagnostics.push(...geometryChecks(svgTree, { font: ctx.font, frames: frameList, nodes: blockRects, frameGap: t.route?.frame_gap_pt ?? 6 }));
  // Different links and attachments never share or crowd a run (wire/collinear-overlap, every format).
  // Parallel runs of different links keep route.min_parallel_gap_pt (route/edge-hugging).
  const owners = wireOwners(serialize(svgTree));
  const overlaps = collinearOverlaps(owners, { collinearGap: t.route?.collinear_gap_pt ?? 1.5, variant });
  const overlapPairs = new Set(overlaps.map((d) => [d.subject.id, d.subject.other].sort().join('|')));
  diagnostics.push(...overlaps);
  for (const d of collinearOverlaps(owners, { collinearGap: t.route?.min_parallel_gap_pt ?? 4, variant })) {
    if (overlapPairs.has([d.subject.id, d.subject.other].sort().join('|'))) continue;
    diagnostics.push({ ...d, code: 'route/edge-hugging', message: `${d.message.replace(/; overlapping wires read as one$/, '')}; parallel links keep ${t.route?.min_parallel_gap_pt ?? 4} pt` });
  }
  const metrics = printMetrics(svgTree);
  if (metrics.minFont < minFontPt) diagnostics.push({ code: 'print/min-font', severity: 'error', message: `${variant}: ${metrics.minFont} pt text below ${minFontPt} pt`, subject: { variant }, evidence: {}, supportedFixes: [] });
  if (metrics.minStroke < minStrokePt) diagnostics.push({ code: 'print/min-stroke', severity: 'error', message: `${variant}: ${metrics.minStroke} pt stroke below ${minStrokePt} pt`, subject: { variant }, evidence: {}, supportedFixes: [] });
  if (maxHeightPt && H > maxHeightPt) diagnostics.push({ code: 'print/max-height', severity: 'error', message: `${variant}: height ${num(H)} pt exceeds ${num(maxHeightPt)} pt`, subject: { variant }, evidence: {}, supportedFixes: ['reduce rows or links', 'raise meta.print.max_height_in for this variant'] });

  return {
    svg: `${serialize(svgTree)}\n`, width_pt: W, height_pt: H, content_width_pt: contentW,
    min_font_pt: metrics.minFont, min_stroke_pt: metrics.minStroke, layout: { labels, spacing_scale: 1, spread: false, centered: W > contentW },
    font: { family: ctx.font.family, sha256: ctx.font.sha256 },
    short_labels_used: labels === 'short' ? doc.blocks.filter((b) => b.short_label).map((b) => b.id) : [],
    diagnostics,
  };
}

// Wire polylines per link or attachment, read from the final SVG
// (`link-<id>-seg<k>`, `att-<id>-seg<k>`; arrowheads excluded).
export function wireOwners(svg) {
  const owners = new Map();
  for (const m of svg.matchAll(/<path\b[^>]*\bid="((?:link|att)-[^"]+?)-seg\d+"[^>]*>/g)) {
    const d = /\bd="([^"]+)"/.exec(m[0]);
    if (!d) continue;
    const pts = [...d[1].matchAll(/[ML]\s*(-?[\d.]+)[ ,]\s*(-?[\d.]+)/g)].map((p) => ({ x: Number(p[1]), y: Number(p[2]) }));
    if (!owners.has(m[1])) owners.set(m[1], { id: m[1], polylines: [] });
    owners.get(m[1]).polylines.push(pts);
  }
  return [...owners.values()];
}

function crossingPoint(pts, box) {
  for (let k = 1; k < pts.length; k += 1) {
    const a = pts[k - 1];
    const b = pts[k];
    if (Math.abs(a.x - b.x) < 0.01) {
      for (const yEdge of [box.y0, box.y1]) if ((a.y - yEdge) * (b.y - yEdge) < 0 && a.x > box.x0 && a.x < box.x1) return { x: a.x, y: yEdge, horizontal: false };
    } else {
      for (const xEdge of [box.x0, box.x1]) if ((a.x - xEdge) * (b.x - xEdge) < 0 && a.y > box.y0 && a.y < box.y1) return { x: xEdge, y: a.y, horizontal: true };
    }
  }
  return null;
}
