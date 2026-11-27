// Fast drop-in for makefun-diff 1.0.0: run(input) returns exactly the patch
// makefun-diff's diffPatch returns for { old, new }, but computed with a
// typed-array Myers search instead of jsdiff's linked-list paths.
//
// v3 notes (this session's third version; v2's search plus a sound prune):
// - Lines are interned to small integer ids through one Map shared by both
//   texts, so every line comparison in the prefix, the suffix and the
//   snakes is one integer === instead of a string comparison. The newline
//   flag is folded into the id: a text's last line, when the text does not
//   end in '\n', gets +2**30 (every interned id is far below that, so a
//   folded id can never equal a plain one, and two folded ids are equal
//   exactly when their lines are). Line equality is therefore pure integer
//   equality everywhere, with no flag test in any hot loop.
// - The search is Myers's greedy search from the reference header: for
//   d = 0, 1, ... and each diagonal k = x - y from -d to d in steps of 2,
//   the furthest point a path of d edits reaches on k is one old line past
//   the (d-1)-point on k-1 (a deletion) or one new line past the (d-1)-point
//   on k+1 (an insertion), whichever lies further into the old text, the
//   deletion when both reach one point; a move past either text's end is no
//   candidate; no edge diagonal is pruned; every run of equal lines is
//   followed as far as it goes; the first path to reach both ends is the
//   script. The furthest x of every diagonal of every d is kept in one
//   Int32Array per d (Vs[d][k+d]), storing x+1 so that 0 means no path and
//   no fill pass is needed; the script is recovered by walking those
//   snapshots backwards, the landing point of each edit step following from
//   its parent's x, so each snake before it is x - xLanding keeps with no
//   re-matching of lines. Out-of-range reads of a previous diagonal array
//   give undefined, which |0 turns into 0 (no path), so the loop carries
//   no explicit bounds checks.
// - THE PRUNE (the v3 change): a point reached in d edits on diagonal k
//   can only lie on the shortest path when the edits still needed to reach
//   the end, at least |k* - k| for the target diagonal k* = n2 - m2, fit
//   in the remaining budget D - d. With any upper bound UB >= D of the
//   edit distance, the band |k - k*| <= UB - d therefore holds every point
//   of the greedy path, and every diagonal outside it is skipped: the band
//   is the full [-d, d] while d <= UB/2 and narrows after it, about
//   halving the diagonal visits. UB comes from upperBound below: the
//   length of a concrete edit script (lines occurring once in each text,
//   matched in order by longest increasing subsequence, each gap between
//   two anchors solved by the same Myers search, or by delete-all plus
//   insert-all when a gap is large), so UB >= D by construction. If a
//   pruned search ever failed to reach both ends by d = UB, that would
//   mean UB < D, and the caller falls back to the unpruned search, so a
//   wrong UB costs time and never correctness.
// - The patch (header, hunks, context 3, runs at most 6 kept lines apart
//   share a hunk, deletions before insertions, '%' after a line with no
//   newline) is built exactly like the reference; patch lines are pushed
//   as separate pieces and joined once, with no per-line concatenation.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** The offset added to a bare last line's id; every interned id is far below it. */
const BARE = 1 << 30;

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  return diffPatch(input.old, input.new);
}

function diffPatch(oldText, newText) {
  // Tokenize: split('\n') parts; line i is parts[i], it carries '\n' iff
  // i < parts.length - 1 (the last part is '' exactly when the text ends
  // in '\n', and then it is not a line at all).
  const A = oldText.split('\n');
  const B = newText.split('\n');
  let n = A.length;
  if (A[n - 1] === '') n--;
  let m = B.length;
  if (B[m - 1] === '') m--;

  // Intern every line to an integer id, one Map for both texts so equal
  // lines share an id. A bare last line (its text does not end in '\n')
  // gets +BARE, which no plain id can equal.
  const ids = new Map();
  let nextId = 1;
  const idA = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const s = A[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
      ids.set(s, id);
    }
    idA[i] = id;
  }
  const idB = new Int32Array(m);
  for (let j = 0; j < m; j++) {
    const s = B[j];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
      ids.set(s, id);
    }
    idB[j] = id;
  }
  if (n > 0 && A.length === n) idA[n - 1] += BARE; // old text ends with no newline
  if (m > 0 && B.length === m) idB[m - 1] += BARE; // new text ends with no newline

  // Common prefix, then common suffix of what is left (integer compares).
  let prefix = 0;
  while (prefix < n && prefix < m && idA[prefix] === idB[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && idA[n - 1 - suffix] === idB[m - 1 - suffix]) suffix++;

  const n2 = n - prefix - suffix;
  const m2 = m - prefix - suffix;
  // Subarray views of the middle slices: no copy, plain indexing below.
  const a2 = idA.subarray(prefix, prefix + n2);
  const b2 = idB.subarray(prefix, prefix + m2);

  // Middle runs, as [kind, count] in order, from the Myers search, pruned
  // by the upper bound and falling back to the unpruned search if the
  // pruned one ever failed to reach both ends.
  const ub = upperBound(a2, b2, n2, m2, nextId);
  let mid = myersRuns(a2, b2, n2, m2, ub);
  if (mid === null) mid = myersRuns(a2, b2, n2, m2, n2 + m2);

  // Full run list: prefix keep, middle, suffix keep, merging adjacent
  // runs of one kind.
  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  };
  pushRun(KEEP, prefix);
  for (let i = 0; i < mid.length; i++) pushRun(mid[i][0], mid[i][1]);
  pushRun(KEEP, suffix);

  // Change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const kind = runs[i][0];
    const count = runs[i][1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // Hunks: change runs at most 2 * 3 kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const aLim = A.length - 1; // line g of A has '\n' iff g < aLim
  const bLim = B.length - 1;
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = first.o - 3 < 0 ? 0 : first.o - 3;
    const newStart = first.p - (first.o - oldStart);
    const after = n - (last.o + last.dels) < 3 ? n - (last.o + last.dels) : 3;
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) pushLine(out, '=', A[at], at < aLim);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', A[c.o + i], c.o + i < aLim);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', B[c.p + i], c.p + i < bLim);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', A[at], at < aLim);
  }
  return out.join('');
}

/** A line as the patch writes it, pushed as pieces: op, the line, a newline, and '%' on a line of its own when it had none. */
function pushLine(out, op, line, hasNL) {
  out.push(op, line, hasNL ? '\n' : '\n%\n');
}

/**
 * An upper bound of the middle slices' edit distance: the length of one
 * concrete edit script. Lines occurring exactly once in each slice are
 * matched in order by longest increasing subsequence of their positions in
 * B; every gap between two matched anchors is solved by the same Myers
 * search when it is small (delete-all plus insert-all when it is large,
 * which is a valid script for the gap either way). Anchors cost nothing,
 * gaps cost their own distance, so the sum is a real script's length and
 * therefore >= the true distance. nextId is one past the largest id.
 */
function upperBound(A, B, n2, m2, nextId) {
  if (n2 === 0 && m2 === 0) return 0;
  if (n2 === 0) return m2;
  if (m2 === 0) return n2;
  // A folded id (>= BARE) is a bare last line: it can only sit at the end
  // of its slice, so it is kept out of the anchor scan (its count array
  // is sized by nextId, which no folded id fits) and left to the final
  // gap, where the gap search still aligns it exactly.
  const limA = n2 > 0 && A[n2 - 1] >= BARE ? n2 - 1 : n2;
  const limB = m2 > 0 && B[m2 - 1] >= BARE ? m2 - 1 : m2;
  const countA = new Int32Array(nextId);
  const countB = new Int32Array(nextId);
  for (let x = 0; x < limA; x++) countA[A[x]]++;
  for (let y = 0; y < limB; y++) countB[B[y]]++;
  const posB = new Int32Array(nextId);
  posB.fill(-1);
  for (let y = 0; y < limB; y++) {
    const id = B[y];
    if (countA[id] === 1 && countB[id] === 1) posB[id] = y;
  }
  // Anchor candidates in A's order: ax[i] in A, ab[i] = its place in B.
  const ax = [];
  const ab = [];
  for (let x = 0; x < limA; x++) {
    const id = A[x];
    if (countA[id] === 1 && countB[id] === 1) {
      ax.push(x);
      ab.push(posB[id]);
    }
  }
  // Longest increasing subsequence of ab, by patience with back-pointers.
  const t = ab.length;
  const tails = []; // tails[p] = index into ab of the smallest tail of a run of length p + 1
  const prev = new Int32Array(t);
  for (let i = 0; i < t; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ab[tails[mid]] < ab[i]) lo = mid + 1;
      else hi = mid;
    }
    prev[i] = lo > 0 ? tails[lo - 1] : -1;
    if (lo === tails.length) tails.push(i);
    else tails[lo] = i;
  }
  // The anchors, in order, as (A position, B position) pairs.
  const anchors = [];
  if (tails.length > 0) {
    let i = tails[tails.length - 1];
    while (i !== -1) {
      anchors.push([ax[i], ab[i]]);
      i = prev[i];
    }
    anchors.reverse();
  }
  // Sum the gaps' distances: identical gaps cost 0, small gaps cost their
  // own Myers distance, large gaps cost delete-all plus insert-all.
  let ub = 0;
  let pa = -1;
  let pb = -1;
  const gapCost = (a0, a1, b0, b1) => {
    const la = a1 - a0;
    const lb = b1 - b0;
    if (la === 0) return lb;
    if (lb === 0) return la;
    let same = la === lb;
    if (same) {
      for (let k = 0; k < la; k++) {
        if (A[a0 + k] !== B[b0 + k]) {
          same = false;
          break;
        }
      }
    }
    if (same) return 0;
    if (la > 64 || lb > 64) return la + lb;
    const runs = myersRuns(A.subarray(a0, a1), B.subarray(b0, b1), la, lb, la + lb);
    if (runs === null) return la + lb;
    let cost = 0;
    for (let i = 0; i < runs.length; i++) {
      if (runs[i][0] !== KEEP) cost += runs[i][1];
    }
    return cost;
  };
  for (let i = 0; i < anchors.length; i++) {
    ub += gapCost(pa + 1, anchors[i][0], pb + 1, anchors[i][1]);
    pa = anchors[i][0];
    pb = anchors[i][1];
  }
  ub += gapCost(pa + 1, n2, pb + 1, m2);
  return ub;
}

/**
 * The edit runs of the middle slices (integer line ids): [kind, count] in
 * order, by the reference's Myers greedy search, or null when maxD edits
 * do not reach both ends. Only diagonals k with |k - k*| <= maxD - d are
 * visited, where k* = n2 - m2 is the target diagonal: a point outside
 * that band cannot lie on a path of maxD edits to both ends, so when
 * maxD >= the true distance the band holds the whole greedy path and the
 * result is the reference's script exactly. Equal ids are equal lines,
 * newline flags included.
 */
function myersRuns(A, B, n2, m2, maxD) {
  if (n2 === 0 && m2 === 0) return [];
  // Vs[d] is the furthest x reached on each diagonal k of d edits, stored
  // as x + 1, so 0 means d edits reach no point on that diagonal.
  const Vs = [];
  // d = 0: the snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < n2 && y < m2 && A[x] === B[y]) {
    x++;
    y++;
  }
  const v0 = new Int32Array(1);
  v0[0] = x + 1;
  Vs.push(v0);
  if (x === n2 && y === m2) return x === 0 ? [] : [[KEEP, x]];

  const kStar = n2 - m2;
  let D = -1;
  let Kend = 0;
  outer: for (let d = 1; d <= maxD; d++) {
    const v = new Int32Array(2 * d + 1); // zero-filled: 0 is no path
    const vp = Vs[d - 1];
    // The band around the target diagonal; k keeps d's parity.
    let klo = kStar - (maxD - d);
    if (klo < -d) klo = -d;
    if (((klo - d) % 2 + 2) % 2 !== 0) klo++;
    let khi = kStar + (maxD - d);
    if (khi > d) khi = d;
    for (let k = klo; k <= khi; k += 2) {
      // Parent furthest x, as x + 1, on k - 1 (deletion) and on k + 1
      // (insertion); an out-of-range read is undefined, |0 makes it 0.
      const sDel = vp[k + d - 2] | 0;
      const sIns = vp[k + d] | 0;
      // Deletion: one old line past sDel - 1, so the furthest x it
      // reaches is sDel; valid while sDel - 1 < n2. Insertion: no old
      // line past sIns - 1, so the furthest x it reaches is sIns - 1;
      // valid while that x minus k is at most m2. Deletion wins ties.
      const xd = sDel > 0 && sDel <= n2 ? sDel : -1;
      const xi = sIns > 0 && sIns - 1 - k <= m2 ? sIns - 1 : -1;
      if (xd < 0 && xi < 0) continue;
      x = xd >= xi ? xd : xi;
      y = x - k;
      while (x < n2 && y < m2 && A[x] === B[y]) {
        x++;
        y++;
      }
      v[k + d] = x + 1;
      if (x === n2 && y === m2) {
        Vs.push(v);
        D = d;
        Kend = k;
        break outer;
      }
    }
    Vs.push(v);
  }
  if (D < 0) return null;

  // Backtrack from (D, Kend): each step's landing point follows from its
  // parent's stored x, so the snake before it is x - xLanding keeps.
  const rev = []; // [kind, count], end to start
  let d = D;
  let k = Kend;
  x = Vs[D][D + Kend] - 1;
  while (d > 0) {
    const vp = Vs[d - 1];
    const sDel = vp[k + d - 2] | 0;
    const sIns = vp[k + d] | 0;
    const xd = sDel > 0 && sDel <= n2 ? sDel : -1;
    const xi = sIns > 0 && sIns - 1 - k <= m2 ? sIns - 1 : -1;
    const isDel = xd >= 0 && xd >= xi;
    const xLand = isDel ? xd : xi;
    const keep = x - xLand;
    if (keep > 0) rev.push([KEEP, keep]);
    rev.push([isDel ? DELETE : INSERT, 1]);
    if (isDel) {
      k = k - 1;
      x = sDel - 1;
    } else {
      k = k + 1;
      x = sIns - 1;
    }
    d--;
  }
  if (x > 0) rev.push([KEEP, x]); // the d = 0 snake from (0, 0)
  // Reverse, merging adjacent runs of one kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const kind = rev[i][0];
    const count = rev[i][1];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}
