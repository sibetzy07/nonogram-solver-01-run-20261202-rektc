// Nonogram solver for make.fun nonogram-solver-01-run-20261202.
//
// Strategy, written from scratch for this entry:
//   1. Exact line solving: for every row/column, a forward/backward DP over the
//      clue's block placements finds the cells every consistent placement
//      agrees on; propagate to a fixed point.
//   2. Probing at the root (capped): try each unknown cell both ways; a value
//      that contradicts is ruled out, and cells both trials agree on are kept.
//   3. Depth-first search branching on a whole LINE: pick the row or column
//      with the fewest consistent placements (>1) and try each placement in
//      turn, propagating after every choice. Falls back to single-cell
//      branching when every line has too many placements to enumerate.
//   4. Deterministic: no clock, no randomness; every budget is counted in
//      work units (line solves / DFS nodes), never in wall time, so two runs
//      write byte-identical output.
//
// Input:  /input/<id>/puzzle.txt (or $MAKEFUN_INPUT_DIR)
// Output: /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR), '#' / '.' rows.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// ---------------------------------------------------------------------------
// Line solving
// ---------------------------------------------------------------------------

interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

/** Reusable scratch buffers for the line DP, sized to the longest line. */
interface Scratch {
  emptyBefore: Int32Array;
  filledBefore: Int32Array;
  fwd: Uint8Array;
  bwd: Uint8Array;
  canEmpty: Uint8Array;
  fillMark: Int32Array;
}

function makeScratch(maxLen: number, maxBlocks: number): Scratch {
  return {
    emptyBefore: new Int32Array(maxLen + 1),
    filledBefore: new Int32Array(maxLen + 1),
    fwd: new Uint8Array((maxBlocks + 1) * (maxLen + 1)),
    bwd: new Uint8Array((maxBlocks + 1) * (maxLen + 2)),
    canEmpty: new Uint8Array(maxLen),
    fillMark: new Int32Array(maxLen + 1),
  };
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.split('\n').map((s) => s.trim()).filter((s) => s.length > 0);
  const [width, height] = lines[0].split(/\s+/).map(Number);
  const clue = (s: string): number[] => (s === '0' ? [] : s.split(/\s+/).map(Number));
  const rows: number[][] = [];
  const cols: number[][] = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y]));
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x]));
  return { width, height, rows, cols };
}

/**
 * Solve one line exactly. `line` holds UNKNOWN/FILLED/EMPTY per cell, `clue`
 * the block lengths. Writes into `out` the cells every placement consistent
 * with both agrees on (UNKNOWN where placements disagree). Returns false when
 * no placement fits (contradiction). Scratch buffers are reused, never allocated.
 */
function solveLine(s: Scratch, line: Int8Array, clue: number[], out: Int8Array): boolean {
  const L = line.length;
  const k = clue.length;
  const W1 = L + 1;
  const W2 = L + 2;
  const { emptyBefore, filledBefore, fwd, bwd, canEmpty, fillMark } = s;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => emptyBefore[b] - emptyBefore[a] === 0;
  const noFilled = (a: number, b: number): boolean => filledBefore[b] - filledBefore[a] === 0;

  // Zero the DP tables' untouched cells: fwd[j][0] (j>=1) and bwd[j][L] (j<k)
  // are read but never written by the recurrences below, so stale values from
  // a previous line would corrupt the result.
  for (let j = 0; j <= k; j++) { fwd[j * W1] = 0; bwd[j * W2 + L] = 0; }
  fwd[0] = noFilled(0, 0) ? 1 : 0;
  bwd[k * W2 + L] = noFilled(L, L) ? 1 : 0;

  // fwd[j * W1 + i]: first j blocks fit inside [0, i).
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    for (let i = 1; i <= L; i++) {
      let ok = fwd[j * W1 + i - 1] === 1 && line[i - 1] !== FILLED;
      const st = i - len;
      if (!ok && st >= 0 && noEmpty(st, i)) {
        if (j === 1) ok = fwd[st] === 1;
        else ok = st >= 1 && line[st - 1] !== FILLED && fwd[(j - 1) * W1 + st - 1] === 1;
      }
      fwd[j * W1 + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return false;

  // bwd[j * W2 + i]: blocks j..k-1 fit inside [i, L).
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[j * W2 + i + 1] === 1;
      const e = i + len;
      if (!ok && e <= L && noEmpty(i, e)) {
        if (j === k - 1) ok = bwd[k * W2 + e] === 1;
        else ok = e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      }
      bwd[j * W2 + i] = ok ? 1 : 0;
    }
  }

  // A cell can be empty when some split point j leaves it outside all blocks.
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) { canEmpty[c] = 0; continue; }
    let ce = 0;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) { ce = 1; break; }
    }
    canEmpty[c] = ce;
  }
  // A cell can be filled when some block placement covers it.
  for (let c = 0; c <= L; c++) fillMark[c] = 0;
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let st = 0; st + len <= L; st++) {
      if (!noEmpty(st, st + len)) continue;
      const left = j === 0 ? fwd[st] === 1 : st >= 1 && line[st - 1] !== FILLED && fwd[j * W1 + st - 1] === 1;
      if (!left) continue;
      const e = st + len;
      const right = j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      fillMark[st]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    const canFill = run > 0;
    const canEmp = canEmpty[c] === 1;
    if (!canFill && !canEmp) return false;
    out[c] = canFill && canEmp ? UNKNOWN : canFill ? FILLED : EMPTY;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Propagation to a fixed point
// ---------------------------------------------------------------------------

interface Work {
  solves: number; // line solves spent
  nodes: number; // DFS nodes visited
  budget: number; // max line solves allowed for this puzzle
}

interface Ctx {
  scratch: Scratch;
  rowBuf: Int8Array;
  rowOut: Int8Array;
  colBuf: Int8Array;
  colOut: Int8Array;
  rowDirty: Uint8Array;
  colDirty: Uint8Array;
}

function makeCtx(p: Puzzle): Ctx {
  const maxLen = Math.max(p.width, p.height);
  let maxBlocks = 0;
  for (const c of [...p.rows, ...p.cols]) if (c.length > maxBlocks) maxBlocks = c.length;
  return {
    scratch: makeScratch(maxLen, maxBlocks),
    rowBuf: new Int8Array(p.width),
    rowOut: new Int8Array(p.width),
    colBuf: new Int8Array(p.height),
    colOut: new Int8Array(p.height),
    rowDirty: new Uint8Array(p.height),
    colDirty: new Uint8Array(p.width),
  };
}

type PropStatus = 'solved' | 'stuck' | 'contradiction' | 'out';

function propagate(p: Puzzle, ctx: Ctx, grid: Int8Array, work: Work, dirtyRows: Uint8Array | null, dirtyCols: Uint8Array | null): PropStatus {
  const W = p.width;
  const H = p.height;
  const rowDirty = ctx.rowDirty;
  const colDirty = ctx.colDirty;
  if (dirtyRows === null) rowDirty.fill(1); else rowDirty.set(dirtyRows);
  if (dirtyCols === null) colDirty.fill(1); else colDirty.set(dirtyCols);
  const { rowBuf, rowOut, colBuf, colOut } = ctx;
  for (let more = true; more;) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++work.solves > work.budget) return 'out';
      if (!solveLine(ctx.scratch, rowBuf, p.rows[y], rowOut)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++work.solves > work.budget) return 'out';
      if (!solveLine(ctx.scratch, colBuf, p.cols[x], colOut)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verify(p, grid) ? 'solved' : 'contradiction';
}

function verify(p: Puzzle, grid: Int8Array): boolean {
  const W = p.width;
  const H = p.height;
  const clueOf = (cells: Int8Array): number[] => {
    const out: number[] = [];
    let runLen = 0;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] === FILLED) runLen++;
      else if (runLen > 0) { out.push(runLen); runLen = 0; }
    }
    if (runLen > 0) out.push(runLen);
    return out;
  };
  const same = (a: number[], b: number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < H; y++) if (!same(clueOf(grid.subarray(y * W, (y + 1) * W)), p.rows[y])) return false;
  const col = new Int8Array(H);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) col[y] = grid[y * W + x];
    if (!same(clueOf(col), p.cols[x])) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Probing: try unknown cells both ways; a contradicting value is ruled out.
// Each trial propagates from only the trial cell's row/column (dirty flags),
// and the whole probing phase has its own small work cap so the search still
// gets its budget when probing stalls.
// ---------------------------------------------------------------------------

function probe(p: Puzzle, ctx: Ctx, grid: Int8Array, work: Work, cap: number): PropStatus {
  const W = p.width;
  const H = p.height;
  const startSolves = work.solves;
  let r = propagate(p, ctx, grid, work, null, null);
  if (r !== 'stuck') return r;
  const dr = new Uint8Array(H);
  const dc = new Uint8Array(W);
  for (let moved = true; moved;) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (work.solves - startSolves > cap) return 'stuck';
      const y = (cell / W) | 0;
      const x = cell % W;
      dr.fill(0); dc.fill(0);
      dr[y] = 1; dc[x] = 1;
      const trialFill = grid.slice();
      trialFill[cell] = FILLED;
      const a = propagate(p, ctx, trialFill, work, dr, dc);
      if (a === 'out') return 'out';
      if (a === 'solved') { grid.set(trialFill); return 'solved'; }
      const trialEmpty = grid.slice();
      trialEmpty[cell] = EMPTY;
      const b = propagate(p, ctx, trialEmpty, work, dr, dc);
      if (b === 'out') return 'out';
      if (b === 'solved' && a === 'contradiction') { grid.set(trialEmpty); return 'solved'; }
      if (a === 'contradiction' && b === 'contradiction') return 'contradiction';
      if (a === 'contradiction') {
        grid.set(trialEmpty);
        moved = true;
      } else if (b === 'contradiction') {
        grid.set(trialFill);
        moved = true;
      } else {
        let changed = false;
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && trialFill[i] !== UNKNOWN && trialFill[i] === trialEmpty[i]) {
            grid[i] = trialFill[i];
            changed = true;
          }
        }
        if (changed) {
          const rr = propagate(p, ctx, grid, work, null, null);
          if (rr === 'out') return 'out';
          if (rr !== 'stuck') return rr;
          moved = true;
        }
      }
    }
  }
  return 'stuck';
}

// ---------------------------------------------------------------------------
// Limited probing at a search node: try both values for the unknown cells of
// the most-constrained lines only (a capped number of trials). A value that
// contradicts is ruled out; cells both trials agree on are kept.
// ---------------------------------------------------------------------------

function nodeProbe(p: Puzzle, ctx: Ctx, grid: Int8Array, work: Work, trialCap: number): PropStatus {
  const W = p.width;
  const H = p.height;
  const dr = new Uint8Array(H);
  const dc = new Uint8Array(W);
  let trials = 0;
  for (let moved = true; moved;) {
    moved = false;
    // Candidate cells: unknown cells on the lines with the fewest unknowns.
    const lineUnknowns: { isRow: boolean; index: number; n: number }[] = [];
    for (let y = 0; y < H; y++) {
      let n = 0;
      for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
      if (n > 0) lineUnknowns.push({ isRow: true, index: y, n });
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
      if (n > 0) lineUnknowns.push({ isRow: false, index: x, n });
    }
    lineUnknowns.sort((a, b) => a.n - b.n || (a.isRow === b.isRow ? a.index - b.index : a.isRow ? -1 : 1));
    const candidates: number[] = [];
    const seen = new Uint8Array(grid.length);
    for (const ln of lineUnknowns) {
      if (candidates.length >= 24) break;
      if (ln.isRow) {
        for (let x = 0; x < W; x++) {
          const i = ln.index * W + x;
          if (grid[i] === UNKNOWN && !seen[i]) { seen[i] = 1; candidates.push(i); }
        }
      } else {
        for (let y = 0; y < H; y++) {
          const i = y * W + ln.index;
          if (grid[i] === UNKNOWN && !seen[i]) { seen[i] = 1; candidates.push(i); }
        }
      }
    }
    for (const cell of candidates) {
      if (grid[cell] !== UNKNOWN) continue;
      if (trials >= trialCap) return 'stuck';
      const y = (cell / W) | 0;
      const x = cell % W;
      dr.fill(0); dc.fill(0);
      dr[y] = 1; dc[x] = 1;
      trials++;
      const trialFill = grid.slice();
      trialFill[cell] = FILLED;
      const a = propagate(p, ctx, trialFill, work, dr, dc);
      if (a === 'out') return 'out';
      if (a === 'solved') { grid.set(trialFill); return 'solved'; }
      trials++;
      const trialEmpty = grid.slice();
      trialEmpty[cell] = EMPTY;
      const b = propagate(p, ctx, trialEmpty, work, dr, dc);
      if (b === 'out') return 'out';
      if (b === 'solved' && a === 'contradiction') { grid.set(trialEmpty); return 'solved'; }
      if (a === 'contradiction' && b === 'contradiction') return 'contradiction';
      if (a === 'contradiction') {
        grid.set(trialEmpty);
        moved = true;
      } else if (b === 'contradiction') {
        grid.set(trialFill);
        moved = true;
      } else {
        let changed = false;
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && trialFill[i] !== UNKNOWN && trialFill[i] === trialEmpty[i]) {
            grid[i] = trialFill[i];
            changed = true;
          }
        }
        if (changed) {
          const rr = propagate(p, ctx, grid, work, null, null);
          if (rr === 'out') return 'out';
          if (rr !== 'stuck') return rr;
          moved = true;
        }
      }
      if (trials >= trialCap) return 'stuck';
    }
  }
  return 'stuck';
}

// ---------------------------------------------------------------------------
// Placement enumeration for one line (used for branching)
// ---------------------------------------------------------------------------

/** All placements of `clue` on a line consistent with `line`; null when more than `cap` exist. */
function enumeratePlacements(line: Int8Array, clue: number[], cap: number): Uint8Array[] | null {
  const L = line.length;
  const k = clue.length;
  const out: Uint8Array[] = [];
  const cur = new Uint8Array(L);
  const minLen = new Int32Array(k + 1);
  for (let j = k - 1; j >= 0; j--) minLen[j] = minLen[j + 1] + clue[j] + (j < k - 1 ? 1 : 0);
  const rec = (j: number, pos: number): boolean => {
    if (out.length > cap) return false;
    if (j === k) {
      for (let i = pos; i < L; i++) if (line[i] === FILLED) return true;
      out.push(cur.slice());
      return true;
    }
    const len = clue[j];
    const lastStart = L - minLen[j];
    for (let s = pos; s <= lastStart; s++) {
      let ok = true;
      for (let i = pos; i < s; i++) if (line[i] === FILLED) { ok = false; break; }
      if (ok) for (let i = s; i < s + len; i++) if (line[i] === EMPTY) { ok = false; break; }
      if (ok && j < k - 1 && s + len < L && line[s + len] === FILLED) ok = false;
      if (!ok) continue;
      for (let i = s; i < s + len; i++) cur[i] = 1;
      const next = j === k - 1 ? s + len : s + len + 1;
      if (!rec(j + 1, next)) return false;
      for (let i = s; i < s + len; i++) cur[i] = 0;
    }
    return true;
  };
  rec(0, 0);
  return out.length > cap ? null : out;
}

// ---------------------------------------------------------------------------
// DFS over line placements (fallback: single-cell branching)
// ---------------------------------------------------------------------------

const PLACEMENT_CAP = 32;

function pickBranch(p: Puzzle, grid: Int8Array): { isRow: boolean; index: number; placements: Uint8Array[] } | null {
  const W = p.width;
  const H = p.height;
  let best: { isRow: boolean; index: number; placements: Uint8Array[] } | null = null;
  const consider = (isRow: boolean, index: number, line: Int8Array, clue: number[]) => {
    let unknown = 0;
    for (let i = 0; i < line.length; i++) if (line[i] === UNKNOWN) unknown++;
    if (unknown === 0 || unknown > 16) return;
    const placements = enumeratePlacements(line, clue, PLACEMENT_CAP);
    if (placements === null) return;
    if (placements.length <= 1) return;
    if (best === null || placements.length < best.placements.length) {
      best = { isRow, index, placements };
    }
  };
  const rowBuf = new Int8Array(W);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) rowBuf[x] = grid[y * W + x];
    consider(true, y, rowBuf, p.rows[y]);
  }
  const colBuf = new Int8Array(H);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) colBuf[y] = grid[y * W + x];
    consider(false, x, colBuf, p.cols[x]);
  }
  return best;
}

function firstUnknownCell(p: Puzzle, grid: Int8Array): number {
  const W = p.width;
  const H = p.height;
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) { n++; if (first < 0) first = y * W + x; }
    if (n > 0 && n < bestCount) { bestCount = n; best = first; }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) { n++; if (first < 0) first = y * W + x; }
    if (n > 0 && n < bestCount) { bestCount = n; best = first; }
  }
  return best;
}

function search(p: Puzzle, ctx: Ctx, grid: Int8Array, work: Work, maxNodes: number): boolean {
  const W = p.width;
  const H = p.height;
  const allRows = new Uint8Array(H).fill(1);
  const allCols = new Uint8Array(W).fill(1);
  const noRows = new Uint8Array(H);
  const noCols = new Uint8Array(W);
  const visit = (g: Int8Array, dirtyRows: Uint8Array | null, dirtyCols: Uint8Array | null, depth: number): Int8Array | null => {
    if (work.nodes >= maxNodes) return null;
    work.nodes++;
    const st = propagate(p, ctx, g, work, dirtyRows, dirtyCols);
    if (st === 'out') return null;
    if (st === 'contradiction') return null;
    if (st === 'solved') return g;
    const probed = nodeProbe(p, ctx, g, work, depth <= 1 ? 96 : 32);
    if (probed === 'out') return null;
    if (probed === 'contradiction') return null;
    if (probed === 'solved') return g;
    const branch = pickBranch(p, g);
    if (branch !== null) {
      for (const placement of branch.placements) {
        const next = g.slice();
        let dr: Uint8Array;
        let dc: Uint8Array;
        if (branch.isRow) {
          const y = branch.index;
          for (let x = 0; x < W; x++) next[y * W + x] = placement[x] === 1 ? FILLED : EMPTY;
          dr = noRows; dc = allCols;
        } else {
          const x = branch.index;
          for (let y = 0; y < H; y++) next[y * W + x] = placement[y] === 1 ? FILLED : EMPTY;
          dr = allRows; dc = noCols;
        }
        const found = visit(next, dr, dc, depth + 1);
        if (found !== null) return found;
        if (work.nodes >= maxNodes || work.solves > work.budget) return null;
      }
      return null;
    }
    const cell = firstUnknownCell(p, g);
    if (cell < 0) return null;
    const cy = (cell / W) | 0;
    const cx = cell % W;
    const dr = new Uint8Array(H);
    const dc = new Uint8Array(W);
    dr[cy] = 1; dc[cx] = 1;
    for (const v of [FILLED, EMPTY]) {
      const next = g.slice();
      next[cell] = v;
      const found = visit(next, dr, dc, depth + 1);
      if (found !== null) return found;
      if (work.nodes >= maxNodes || work.solves > work.budget) return null;
    }
    return null;
  };
  const found = visit(grid, null, null, 0);
  if (found !== null) {
    grid.set(found);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Solve one puzzle. Budgets are counted in work units, never wall time.
// ---------------------------------------------------------------------------

function solvePuzzle(p: Puzzle): { grid: Int8Array; work: Work } {
  const cells = p.width * p.height;
  const big = cells > 2500;
  const mid = cells > 900;
  // Work budgets (line solves) keep the whole 10-puzzle set far under the
  // 60 s wall: small ~30k, mid ~150k, big ~100k each, ~760k total.
  const budget = big ? 100000 : mid ? 150000 : 30000;
  const probeCap = big ? 60000 : mid ? 120000 : 30000;
  const maxNodes = big ? 8000 : mid ? 6000 : 2000;
  const ctx = makeCtx(p);
  const work: Work = { solves: 0, nodes: 0, budget };
  const grid = new Int8Array(cells);
  const r = probe(p, ctx, grid, work, probeCap);
  if (r === 'solved') return { grid, work };
  if (r === 'stuck') {
    if (search(p, ctx, grid, work, maxNodes)) return { grid, work };
  }
  // Unsolved within budget: return the best partial grid (unknowns empty).
  // Still a validly formatted answer, worth 0 for this puzzle only.
  return { grid, work };
}

function gridText(p: Puzzle, grid: Int8Array): string {
  const W = p.width;
  const lines: string[] = [];
  for (let y = 0; y < p.height; y++) {
    let s = '';
    for (let x = 0; x < W; x++) s += grid[y * W + x] === FILLED ? '#' : '.';
    lines.push(s);
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Main: solve every instance in the input dir.
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const puzzle = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const { grid } = solvePuzzle(puzzle);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
}
