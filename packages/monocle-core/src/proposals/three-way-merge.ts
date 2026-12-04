import { REBASE_CONFLICT_MARKERS } from "@monocle/contracts";

export interface ThreeWayMerge {
  /** Merged text; unresolved regions are framed with {@link REBASE_CONFLICT_MARKERS}. */
  readonly content: string;
  /** Number of regions both sides changed differently. */
  readonly conflicts: number;
}

/**
 * Deterministic line-based diff3 merge of `proposed` (made against `base`) onto `current`. A region changed on one
 * side only takes that side; identical changes are taken once; regions both sides changed differently (including
 * adjacent lines) are conflicts and keep both versions between markers. Line endings are preserved as written.
 */
export function threeWayMerge(base: string, current: string, proposed: string): ThreeWayMerge {
  const o = lines(base);
  const a = lines(current);
  const b = lines(proposed);
  const matchA = matches(o, a);
  const matchB = matches(o, b);
  const out: string[] = [];
  let conflicts = 0;
  let i = 0;
  let ia = 0;
  let ib = 0;

  const resolve = (oEnd: number, aEnd: number, bEnd: number): void => {
    const os = o.slice(i, oEnd);
    const as = a.slice(ia, aEnd);
    const bs = b.slice(ib, bEnd);
    if (same(as, os)) out.push(...bs);
    else if (same(bs, os) || same(as, bs)) out.push(...as);
    else {
      conflicts++;
      out.push(`${REBASE_CONFLICT_MARKERS.current}\n`, ...terminated(as), `${REBASE_CONFLICT_MARKERS.separator}\n`, ...terminated(bs));
      out.push(`${REBASE_CONFLICT_MARKERS.proposed}\n`);
    }
    i = oEnd;
    ia = aEnd;
    ib = bEnd;
  };

  while (i < o.length || ia < a.length || ib < b.length) {
    let k = 0;
    while (i + k < o.length && matchA[i + k] === ia + k && matchB[i + k] === ib + k) k++;
    if (k > 0) {
      out.push(...o.slice(i, i + k));
      i += k;
      ia += k;
      ib += k;
      continue;
    }
    let j = i;
    while (j < o.length && (matchA[j]! < 0 || matchB[j]! < 0)) j++;
    if (j === o.length) resolve(o.length, a.length, b.length);
    else resolve(j, matchA[j]!, matchB[j]!);
  }
  return { content: out.join(""), conflicts };
}

/** Whether `text` holds a conflict region {@link threeWayMerge} left unresolved. */
export function hasRebaseConflict(text: string): boolean {
  const all = lines(text).map((l) => l.replace(/\r?\n$/, ""));
  const start = all.indexOf(REBASE_CONFLICT_MARKERS.current);
  return start >= 0 && all.indexOf(REBASE_CONFLICT_MARKERS.proposed, start) > start;
}

function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** A side ending without a newline must not run into the marker that follows it. */
function terminated(side: readonly string[]): string[] {
  const last = side.at(-1);
  return last === undefined || last.endsWith("\n") ? [...side] : [...side.slice(0, -1), `${last}\n`];
}

function same(x: readonly string[], y: readonly string[]): boolean {
  return x.length === y.length && x.every((line, n) => line === y[n]);
}

/** Above this many LCS cells the middle of a change is left unmatched (a coarser but still safe merge). */
const MAX_LCS_CELLS = 4_000_000;

/** For each line of `o`, the index of its partner in `x` in a longest common subsequence, or -1. */
function matches(o: readonly string[], x: readonly string[]): number[] {
  const result = new Array<number>(o.length).fill(-1);
  let start = 0;
  while (start < o.length && start < x.length && o[start] === x[start]) result[start] = start++;
  let endO = o.length;
  let endX = x.length;
  while (endO > start && endX > start && o[endO - 1] === x[endX - 1]) result[--endO] = --endX;
  const rows = endO - start + 1;
  const cols = endX - start + 1;
  if (rows * cols > MAX_LCS_CELLS) return result;
  const lcs = new Uint32Array(rows * cols);
  for (let p = rows - 2; p >= 0; p--) {
    for (let q = cols - 2; q >= 0; q--) {
      lcs[p * cols + q] =
        o[start + p] === x[start + q] ? lcs[(p + 1) * cols + q + 1]! + 1 : Math.max(lcs[(p + 1) * cols + q]!, lcs[p * cols + q + 1]!);
    }
  }
  let p = 0;
  let q = 0;
  while (p < rows - 1 && q < cols - 1) {
    if (o[start + p] === x[start + q]) result[start + p++] = start + q++;
    else if (lcs[(p + 1) * cols + q]! >= lcs[p * cols + q + 1]!) p++;
    else q++;
  }
  return result;
}
