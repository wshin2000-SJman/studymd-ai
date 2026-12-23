/**
 * A small line diff for the "Previous versions" panel (no package): the common start and end
 * are skipped, the middle gets a shortest diff (LCS) when it is small enough, otherwise it is
 * shown as removed + added. Texts over MAX_DIFF_LINES lines are not compared at all.
 */

export const MAX_DIFF_LINES = 5000;
/** Largest LCS table (old middle lines x new middle lines) we fill in. */
const MAX_CELLS = 4_000_000;

export type DiffLine = { kind: 'same' | 'add' | 'del'; text: string };
export type DiffResult = { lines: DiffLine[]; added: number; removed: number };
export type DiffItem = DiffLine | { kind: 'skip'; count: number };

/** Lines of `oldText` (an earlier version) against `newText` (the current text); null = too big. */
export function lineDiff(oldText: string, newText: string): DiffResult | null {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return null;

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  const same = (text: string) => lines.push({ kind: 'same', text });
  const del = (text: string) => {
    lines.push({ kind: 'del', text });
    removed++;
  };
  const add = (text: string) => {
    lines.push({ kind: 'add', text });
    added++;
  };

  for (let i = 0; i < start; i++) same(a[i]);

  const n = endA - start;
  const m = endB - start;
  if (n * m > MAX_CELLS) {
    for (let i = start; i < endA; i++) del(a[i]);
    for (let j = start; j < endB; j++) add(b[j]);
  } else if (n > 0 || m > 0) {
    // dp[i][j]: longest common lines of a[start+i..endA) and b[start+j..endB).
    const w = m + 1;
    const dp = new Uint16Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] =
          a[start + i] === b[start + j]
            ? dp[(i + 1) * w + j + 1] + 1
            : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) {
        same(a[start + i]);
        i++;
        j++;
      } else if (j >= m || (i < n && dp[(i + 1) * w + j] >= dp[i * w + j + 1])) {
        del(a[start + i]);
        i++;
      } else {
        add(b[start + j]);
        j++;
      }
    }
  }

  for (let i = endA; i < a.length; i++) same(a[i]);
  return { lines, added, removed };
}

/** Keeps `context` unchanged lines around each change; longer unchanged runs become one 'skip'. */
export function collapseSame(lines: DiffLine[], context = 3): DiffItem[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((l, i) => {
    if (l.kind === 'same') return;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true;
  });
  const out: DiffItem[] = [];
  let skipped = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (skipped) out.push({ kind: 'skip', count: skipped });
      skipped = 0;
      out.push(l);
    } else {
      skipped++;
    }
  });
  if (skipped) out.push({ kind: 'skip', count: skipped });
  return out;
}
