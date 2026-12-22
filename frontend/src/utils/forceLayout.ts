/**
 * A small force layout (Fruchterman–Reingold) for the note graph. Pure and deterministic for a
 * seed. Above 500 nodes, repulsion only looks at nearby nodes (a uniform grid), so the work per
 * iteration grows about linearly instead of with the square of the node count.
 */

export interface LayoutResult {
  x: Float32Array;
  y: Float32Array;
  /** Iterations actually run. */
  iterations: number;
}

/** Ideal edge length, in layout units. */
const K = 30;
const GRID_ABOVE = 500;
const CUTOFF = K * 4;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Default iterations: big graphs settle with fewer and each one costs more. */
const defaultIterations = (n: number) => (n > 1000 ? 120 : 300);

/** A layout run in slices, so the page can draw between them (GraphModal steps it per frame). */
export interface LayoutRun {
  x: Float32Array;
  y: Float32Array;
  /** Iterations this run will do. */
  total: number;
  /** Iterations done so far. */
  done: number;
  /** Runs up to `count` more iterations; true once all are done. */
  step(count: number): boolean;
}

export function layoutGraph(
  nodeCount: number,
  edges: readonly [number, number][],
  opts: { iterations?: number; seed?: number } = {}
): LayoutResult {
  const run = createLayout(nodeCount, edges, opts);
  run.step(run.total);
  return { x: run.x, y: run.y, iterations: run.done };
}

export function createLayout(
  nodeCount: number,
  edges: readonly [number, number][],
  opts: { iterations?: number; seed?: number } = {}
): LayoutRun {
  const n = nodeCount;
  const iterations = n < 2 ? 0 : Math.max(0, Math.floor(opts.iterations ?? defaultIterations(n)));
  const rand = mulberry32(opts.seed ?? 1);
  const x = new Float32Array(n);
  const y = new Float32Array(n);
  const spread = K * Math.sqrt(Math.max(n, 1));
  for (let i = 0; i < n; i++) {
    const angle = rand() * Math.PI * 2;
    const r = spread * Math.sqrt(rand());
    x[i] = Math.cos(angle) * r;
    y[i] = Math.sin(angle) * r;
  }
  const dx = new Float32Array(n);
  const dy = new Float32Array(n);
  const useGrid = n > GRID_ABOVE;
  const startTemp = spread / 4;

  const repel = (i: number, j: number) => {
    let ex = x[i] - x[j];
    let ey = y[i] - y[j];
    let d2 = ex * ex + ey * ey;
    if (d2 < 0.01) {
      // Same spot: push apart in a fixed direction so the result stays deterministic.
      ex = 0.1 * ((i % 7) - 3 || 1);
      ey = 0.1 * ((j % 5) - 2 || 1);
      d2 = ex * ex + ey * ey;
    }
    if (useGrid && d2 > CUTOFF * CUTOFF) return;
    const f = (K * K) / d2; // (k² / d) / d, applied to the unnormalised vector
    dx[i] += ex * f;
    dy[i] += ey * f;
    dx[j] -= ex * f;
    dy[j] -= ey * f;
  };

  const iterate = (it: number) => {
    dx.fill(0);
    dy.fill(0);

    if (!useGrid) {
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) repel(i, j);
    } else {
      const cells = new Map<number, number[]>();
      const cellOf = (v: number) => Math.floor(v / CUTOFF);
      const keyOf = (cx: number, cy: number) => cx * 73856093 + cy * 19349663;
      for (let i = 0; i < n; i++) {
        const k = keyOf(cellOf(x[i]), cellOf(y[i]));
        const list = cells.get(k);
        if (list) list.push(i);
        else cells.set(k, [i]);
      }
      for (let i = 0; i < n; i++) {
        const cx = cellOf(x[i]);
        const cy = cellOf(y[i]);
        for (let ox = -1; ox <= 1; ox++) {
          for (let oy = -1; oy <= 1; oy++) {
            const list = cells.get(keyOf(cx + ox, cy + oy));
            if (!list) continue;
            for (const j of list) if (j > i) repel(i, j);
          }
        }
      }
    }

    for (const [a, b] of edges) {
      const ex = x[a] - x[b];
      const ey = y[a] - y[b];
      const d = Math.sqrt(ex * ex + ey * ey) || 0.01;
      const f = d / K; // (d² / k) / d
      dx[a] -= ex * f;
      dy[a] -= ey * f;
      dx[b] += ex * f;
      dy[b] += ey * f;
    }

    const temp = startTemp * (1 - it / iterations) + 0.5;
    for (let i = 0; i < n; i++) {
      // Gentle pull to the centre keeps unlinked notes from drifting away.
      dx[i] -= x[i] * 0.01;
      dy[i] -= y[i] * 0.01;
      const len = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i]);
      if (len > 0) {
        const step = Math.min(len, temp) / len;
        x[i] += dx[i] * step;
        y[i] += dy[i] * step;
      }
    }
  };

  const run: LayoutRun = {
    x,
    y,
    total: iterations,
    done: 0,
    step(count: number) {
      const end = Math.min(iterations, run.done + Math.max(0, Math.floor(count)));
      while (run.done < end) iterate(run.done++);
      return run.done >= iterations;
    },
  };
  return run;
}
