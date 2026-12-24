/**
 * Line-based 3-way merge engine for concurrent agent/human text edits.
 *
 * Given (base, ours=currentServer, theirs=incomingEdit):
 * - Computes LCS diffs base->ours and base->theirs.
 * - Groups edits into hunks anchored to base line intervals.
 * - If hunks do not overlap (or make identical changes), merges cleanly!
 * - If hunks overlap with differing content, reports conflict=true and produces
 *   a standard conflict-annotated view as well as signaling the server to create
 *   a conflict recovery copy so no edit is lost.
 */

export interface ThreeWayMergeResult {
  merged: boolean;
  conflict: boolean;
  content: string;
  conflictCount: number;
}

interface EditOp {
  baseStart: number;
  baseEnd: number; // exclusive
  replacement: string[];
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.split("\n");
}

/**
 * Computes LCS-backed line edit hunks from `base` to `target`.
 */
function diffBaseToTarget(base: string[], target: string[]): EditOp[] {
  const n = base.length;
  const m = target.length;

  // Guard against extreme files in Worker CPU budget: fall back to whole-file hunk
  if (n * m > 2_500_000) {
    if (base.join("\n") === target.join("\n")) return [];
    return [{ baseStart: 0, baseEnd: n, replacement: target }];
  }

  // Standard DP LCS table (compact Int32Array)
  const stride = m + 1;
  const dp = new Int32Array((n + 1) * stride);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (base[i] === target[j]) {
        dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
      } else {
        const down = dp[(i + 1) * stride + j];
        const right = dp[i * stride + (j + 1)];
        dp[i * stride + j] = down >= right ? down : right;
      }
    }
  }

  // Reconstruct matching anchors (baseIdx, targetIdx)
  const anchors: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (base[i] === target[j]) {
      anchors.push([i, j]);
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      i++;
    } else {
      j++;
    }
  }
  anchors.push([n, m]);

  const ops: EditOp[] = [];
  let prevB = 0;
  let prevT = 0;
  for (const [b, t] of anchors) {
    if (b > prevB || t > prevT) {
      ops.push({
        baseStart: prevB,
        baseEnd: b,
        replacement: target.slice(prevT, t),
      });
    }
    prevB = b + 1;
    prevT = t + 1;
  }
  return ops;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function threeWayMerge(
  baseText: string,
  oursText: string,
  theirsText: string,
  oursLabel = "current",
  theirsLabel = "incoming"
): ThreeWayMergeResult {
  if (oursText === theirsText) {
    return { merged: true, conflict: false, content: oursText, conflictCount: 0 };
  }
  if (baseText === oursText) {
    return { merged: true, conflict: false, content: theirsText, conflictCount: 0 };
  }
  if (baseText === theirsText) {
    return { merged: true, conflict: false, content: oursText, conflictCount: 0 };
  }

  const base = splitLines(baseText);
  const ours = splitLines(oursText);
  const theirs = splitLines(theirsText);

  const ourOps = diffBaseToTarget(base, ours);
  const theirOps = diffBaseToTarget(base, theirs);

  const out: string[] = [];
  let baseCursor = 0;
  let oi = 0;
  let ti = 0;
  let conflictCount = 0;

  while (oi < ourOps.length || ti < theirOps.length) {
    const o = oi < ourOps.length ? ourOps[oi] : null;
    const t = ti < theirOps.length ? theirOps[ti] : null;

    if (o && (!t || o.baseEnd < t.baseStart || (o.baseEnd === t.baseStart && o.baseStart < t.baseStart))) {
      // Only ours touches this span
      while (baseCursor < o.baseStart) out.push(base[baseCursor++]);
      out.push(...o.replacement);
      baseCursor = o.baseEnd;
      oi++;
      continue;
    }

    if (t && (!o || t.baseEnd < o.baseStart || (t.baseEnd === o.baseStart && t.baseStart < o.baseStart))) {
      // Only theirs touches this span
      while (baseCursor < t.baseStart) out.push(base[baseCursor++]);
      out.push(...t.replacement);
      baseCursor = t.baseEnd;
      ti++;
      continue;
    }

    // Both o and t exist and overlap (or both insert at the exact same base point)
    if (o && t) {
      if (
        o.baseStart === t.baseStart &&
        o.baseEnd === t.baseEnd &&
        arraysEqual(o.replacement, t.replacement)
      ) {
        // Identical concurrent change — converge cleanly!
        while (baseCursor < o.baseStart) out.push(base[baseCursor++]);
        out.push(...o.replacement);
        baseCursor = o.baseEnd;
        oi++;
        ti++;
        continue;
      }

      // Compute combined overlapping region across any chained overlaps
      const regionStart = Math.min(o.baseStart, t.baseStart);
      let regionEnd = Math.max(o.baseEnd, t.baseEnd);
      const oGroup: EditOp[] = [o];
      const tGroup: EditOp[] = [t];
      oi++;
      ti++;

      let expanded = true;
      while (expanded) {
        expanded = false;
        while (oi < ourOps.length && ourOps[oi].baseStart <= regionEnd) {
          regionEnd = Math.max(regionEnd, ourOps[oi].baseEnd);
          oGroup.push(ourOps[oi++]);
          expanded = true;
        }
        while (ti < theirOps.length && theirOps[ti].baseStart <= regionEnd) {
          regionEnd = Math.max(regionEnd, theirOps[ti].baseEnd);
          tGroup.push(theirOps[ti++]);
          expanded = true;
        }
      }

      while (baseCursor < regionStart) out.push(base[baseCursor++]);

      // Materialize ours and theirs over [regionStart, regionEnd)
      const materialize = (ops: EditOp[]): string[] => {
        const res: string[] = [];
        let cur = regionStart;
        for (const op of ops) {
          while (cur < op.baseStart) res.push(base[cur++]);
          res.push(...op.replacement);
          cur = op.baseEnd;
        }
        while (cur < regionEnd) res.push(base[cur++]);
        return res;
      };

      const oLines = materialize(oGroup);
      const tLines = materialize(tGroup);

      if (arraysEqual(oLines, tLines)) {
        out.push(...oLines);
      } else {
        conflictCount++;
        out.push(`<<<<<<< ${oursLabel}`);
        out.push(...oLines);
        out.push("=======");
        out.push(...tLines);
        out.push(`>>>>>>> ${theirsLabel}`);
      }
      baseCursor = regionEnd;
    }
  }

  while (baseCursor < base.length) {
    out.push(base[baseCursor++]);
  }

  return {
    merged: conflictCount === 0,
    conflict: conflictCount > 0,
    content: out.join("\n"),
    conflictCount,
  };
}

export function makeConflictCopyPath(originalPath: string, revision: number, suffix: string): string {
  const slash = originalPath.lastIndexOf("/");
  const dir = slash === -1 ? "" : originalPath.slice(0, slash + 1);
  const name = slash === -1 ? originalPath : originalPath.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  if (dot > 0) {
    return `${dir}${name.slice(0, dot)}.conflict-r${revision}-${suffix}${name.slice(dot)}`;
  }
  return `${dir}${name}.conflict-r${revision}-${suffix}`;
}
