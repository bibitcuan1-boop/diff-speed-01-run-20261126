// A fast drop-in for makefun-diff 1.0.0.
//
// The task: for an input { old, new } of two texts, return exactly the patch
// makefun-diff 1.0.0 returns, as one JSON string. The patch rule, in short:
// cut each text into lines after every "\n" (a last line without one is a line
// too), keep the longest common prefix, then the longest common suffix, and
// between them run Myers's greedy search with make.fun's tie-break (when a
// deletion and an insertion reach the same point, the deletion wins; no edge
// diagonal is pruned; every run of equal lines is followed as far as it goes).
// The first path to reach both ends is the edit script, and the patch is
// written from it with 3 lines of context and hunks merged across gaps of at
// most 6 kept lines.
//
// Speed, against the reference: the reference keeps every search path as a
// linked list of small objects, allocating one or two objects per search cell,
// and compares lines as strings in the snake. This module does the same
// search, cell for cell, but
//   - every distinct line is interned once to a small integer id, so the
//     snake compares integers instead of strings;
//   - the search keeps its furthest-reached point per diagonal in one flat
//     Int32Array, one snapshot per edit depth, and rebuilds the winning path
//     by walking those snapshots backwards, so the hot loop allocates
//     nothing at all;
//   - the patch is built from the rebuilt runs with plain string pushes,
//     the same layout the reference writes.
//
// Nothing here changes the search's decisions: the diagonals are visited in
// the same order, the tie-break is the same, the bounds are the same, and the
// backtrack replays the forward choices exactly. Identical decisions mean an
// identical script, and an identical script means an identical patch.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds, as small integers. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(last + 1);
  let count = 0;
  for (let i = 0; i < last; i++) lines[count++] = parts[i] + '\n';
  if (parts[last] !== '') lines[count++] = parts[last];
  lines.length = count;
  return lines;
}

/** Give every distinct line one integer id, shared by both texts, and fill the id array for one text's lines. */
function intern(lines, ids, table) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let id = table.get(line);
    if (id === undefined) {
      id = table.size;
      table.set(line, id);
    }
    ids[i] = id;
  }
}

/** Copy a slice of line ids into its own array with a sentinel past its end. The snake then needs no bounds checks: the sentinel id of one text never equals any id, nor the other text's sentinel, so the walk stops exactly at the end. */
function withSentinel(ids, from, to, sentinel) {
  const out = new Int32Array(to - from + 1);
  out.set(ids.subarray(from, to));
  out[to - from] = sentinel;
  return out;
}

/** The runs of the edit script of the middle slices, [{ kind, count }], in order. */
function editRuns(a, b, n, m) {
  // One flat buffer holding every depth's furthest-x array: depth d lives at
  // [d*d, d*d + 2d], its diagonal k at d*d + (k + d) / 2, -1 for "no path".
  // It grows by doubling while the search deepens; a snapshot is only ever
  // read after its depth is finished, so growing never disturbs the search.
  // The inner loop walks the diagonals with a running index j = (k + d) / 2,
  // so the two predecessors on the depth below are just the entries at j - 1
  // and j of that depth's slice, and this depth's own entry is at j.
  let cap = 4096;
  let v = new Int32Array((cap + 1) * (cap + 1));
  const grow = (need) => {
    if (need <= cap) return;
    while (cap < need) cap *= 2;
    const next = new Int32Array((cap + 1) * (cap + 1));
    // Depths 0..need-1 are written and occupy [0, need*need).
    next.set(v.subarray(0, need * need));
    v = next;
  };

  // Depth 0: the snake from the start (the sentinels stop it at either end).
  let x = 0;
  let y = 0;
  while (a[x] === b[y]) { x++; y++; }
  v[0] = x;
  if (x >= n && y >= m) return [];
  let doneD = -1;
  let doneK = 0;

  for (let d = 1; d <= n + m; d++) {
    grow(d);
    const prev = v.subarray((d - 1) * (d - 1), (d - 1) * (d - 1) + 2 * d - 1);
    const here = v.subarray(d * d, d * d + 2 * d + 1);
    for (let k = -d, j = 0; k <= d; k += 2, j++) {
      // The two predecessors on depth d - 1: a deletion from k - 1, an
      // insertion from k + 1. Each is a candidate only when its path exists
      // and the line it would consume is still inside its text.
      let del = -1;
      let ins = -1;
      if (j > 0) {
        const p = prev[j - 1];
        if (p >= 0 && p < n) del = p + 1;
      }
      if (j < d) {
        const p = prev[j];
        if (p >= 0 && p - (k + 1) < m) ins = p;
      }
      if (del < 0 && ins < 0) {
        here[j] = -1;
        continue;
      }
      // make.fun's tie-break: the deletion when both reach one point.
      x = del >= 0 && (ins < 0 || del >= ins) ? del : ins;
      y = x - k;
      while (a[x] === b[y]) { x++; y++; }
      here[j] = x;
      if (x >= n && y >= m) { doneD = d; doneK = k; break; }
    }
    if (doneD >= 0) break;
  }
  if (doneD < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the snapshots backwards, replaying the forward choices: at each
  // depth the move is the one whose pre-snake point the forward search
  // picked, and the kept run is the snake from that point to this one.
  const rev = [];
  const push = (kind, count) => {
    const last = rev[rev.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else rev.push({ kind, count });
  };
  let d = doneD;
  let k = doneK;
  x = n;
  y = m;
  while (d > 0) {
    const base = (d - 1) * (d - 1);
    let del = -1;
    let ins = -1;
    if (k - 1 >= -(d - 1)) {
      const prev = v[base + ((k + d - 2) >> 1)];
      if (prev >= 0 && prev < n) del = prev + 1;
    }
    if (k + 1 <= d - 1) {
      const prev = v[base + ((k + d) >> 1)];
      if (prev >= 0 && prev - (k + 1) < m) ins = prev;
    }
    const byDeletion = del >= 0 && (ins < 0 || del >= ins);
    const xm = byDeletion ? del : ins;
    const ym = xm - k;
    if (x - xm > 0) push(KEEP, x - xm);
    if (byDeletion) {
      push(DELETE, 1);
      x = xm - 1;
      y = ym;
      k = k - 1;
    } else {
      push(INSERT, 1);
      x = xm;
      y = ym - 1;
      k = k + 1;
    }
    d--;
  }
  if (x > 0) push(KEEP, x);
  rev.reverse();
  return rev;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;

  // Line ids, one table for both texts, so equal lines share one id.
  const table = new Map();
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  intern(aLines, a, table);
  intern(bLines, b, table);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const mid = editRuns(
    withSentinel(a, prefix, n - suffix, -1),
    withSentinel(b, prefix, m - suffix, -2),
    n - prefix - suffix,
    m - prefix - suffix,
  );

  // The full run list: the kept prefix, the middle script, the kept suffix.
  const runs = [];
  const addRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  addRun(KEEP, prefix);
  for (const r of mid) addRun(r.kind, r.count);
  addRun(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
