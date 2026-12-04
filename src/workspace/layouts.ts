/**
 * Multi-chart layouts as split trees.
 *
 * A layout is written in a tiny notation and parsed into a tree:
 *   x          one chart
 *   h(a,b,..)  children side by side (vertical dividers)
 *   v(a,b,..)  children stacked (horizontal dividers)
 * e.g. "h(x,v(x,x))" = one large chart on the left, two stacked on the right.
 *
 * The notation string doubles as the layout id that gets saved. Charts are
 * numbered in reading order (depth-first), which is the order slots fill in.
 */

export type LayoutNode = { kind: "leaf" } | { kind: "split"; dir: "h" | "v"; children: LayoutNode[]; sizes: number[] };

export interface LayoutDef {
  id: string;
  count: number;
}

const n = (k: number, item = "x") => Array.from({ length: k }, () => item).join(",");
const row = (k: number) => `h(${n(k)})`;
const col = (k: number) => `v(${n(k)})`;
/** `cols` x `rows` grid, row-major so charts number left-to-right, top-to-bottom. */
const grid = (cols: number, rows: number) => `v(${n(rows, row(cols))})`;

/** Layout catalog grouped by chart count, modeled on TradingView's layout menu. */
const CATALOG: Record<number, string[]> = {
  1: ["x"],
  2: [row(2), col(2)],
  3: [row(3), col(3), `h(x,${col(2)})`, `h(${col(2)},x)`, `v(${row(2)},x)`, `v(x,${row(2)})`],
  4: [grid(2, 2), col(4), row(4), `h(x,${col(3)})`, `h(${col(3)},x)`, `v(x,${row(3)})`, `v(${row(3)},x)`, `h(x,x,${col(2)})`, `h(${col(2)},x,x)`, `h(x,v(x,${row(2)}))`],
  5: [`v(${row(2)},${row(3)})`, `v(${row(3)},${row(2)})`, `h(${col(2)},${col(3)})`, `h(${col(3)},${col(2)})`, `h(x,${col(4)})`, `h(${col(4)},x)`, `v(x,${row(4)})`, `v(${row(4)},x)`, row(5), col(5)],
  6: [grid(3, 2), grid(2, 3), row(6), col(6), `h(x,${col(5)})`, `v(x,${row(5)})`],
  7: [`v(${row(4)},${row(3)})`, row(7), `h(x,${grid(2, 3)})`],
  8: [grid(4, 2), grid(2, 4), row(8), col(8)],
  9: [grid(3, 3), `v(${row(4)},${row(5)})`, row(9), col(9)],
  10: [grid(5, 2), row(10), col(10)],
  12: [grid(6, 2), grid(4, 3), grid(3, 4)],
  14: [grid(7, 2)],
  16: [grid(8, 2), grid(4, 4)],
};

export const LAYOUT_GROUPS: { count: number; layouts: LayoutDef[] }[] = Object.entries(CATALOG).map(([count, ids]) => ({
  count: Number(count),
  layouts: ids.map((id) => ({ id, count: Number(count) })),
}));

export const DEFAULT_LAYOUT = "x";

export function isKnownLayout(id: string): boolean {
  return LAYOUT_GROUPS.some((g) => g.layouts.some((l) => l.id === id));
}

/** Parses layout notation into a tree with equal sizes. */
export function parseLayout(src: string): LayoutNode {
  let pos = 0;
  const node = (): LayoutNode => {
    const c = src[pos];
    if (c === "x") {
      pos++;
      return { kind: "leaf" };
    }
    if ((c === "h" || c === "v") && src[pos + 1] === "(") {
      pos += 2;
      const children: LayoutNode[] = [node()];
      while (src[pos] === ",") {
        pos++;
        children.push(node());
      }
      if (src[pos] !== ")") throw new Error(`Bad layout "${src}" at ${pos}`);
      pos++;
      return { kind: "split", dir: c, children, sizes: children.map(() => 1 / children.length) };
    }
    throw new Error(`Bad layout "${src}" at ${pos}`);
  };
  const tree = node();
  if (pos !== src.length) throw new Error(`Bad layout "${src}"`);
  return tree;
}

export function countLeaves(node: LayoutNode): number {
  return node.kind === "leaf" ? 1 : node.children.reduce((a, c) => a + countLeaves(c), 0);
}

/** Split sizes as nested arrays (for saving), in depth-first order of split nodes. */
export function getSizes(node: LayoutNode, out: number[][] = []): number[][] {
  if (node.kind === "split") {
    out.push([...node.sizes]);
    node.children.forEach((c) => getSizes(c, out));
  }
  return out;
}

/** Restores saved sizes if they match the tree's shape; otherwise leaves sizes equal. */
export function applySizes(node: LayoutNode, saved: unknown): void {
  if (!Array.isArray(saved)) return;
  const splits: Extract<LayoutNode, { kind: "split" }>[] = [];
  const walk = (nd: LayoutNode) => {
    if (nd.kind === "split") {
      splits.push(nd);
      nd.children.forEach(walk);
    }
  };
  walk(node);
  if (saved.length !== splits.length) return;
  splits.forEach((s, i) => {
    const sz = saved[i];
    if (Array.isArray(sz) && sz.length === s.sizes.length && sz.every((v) => typeof v === "number" && v > 0)) {
      const total = sz.reduce((a: number, b: number) => a + b, 0);
      s.sizes = sz.map((v: number) => v / total);
    }
  });
}

/** Small SVG picture of a layout for the picker and toolbar button. */
export function layoutIcon(id: string, w = 20, h = 16): string {
  const tree = parseLayout(id);
  const rects: string[] = [];
  const walk = (nd: LayoutNode, x: number, y: number, rw: number, rh: number) => {
    if (nd.kind === "leaf") {
      rects.push(`<rect x="${(x + 0.5).toFixed(2)}" y="${(y + 0.5).toFixed(2)}" width="${(rw - 1).toFixed(2)}" height="${(rh - 1).toFixed(2)}" rx="1.2"/>`);
      return;
    }
    let off = 0;
    nd.children.forEach((c, i) => {
      const f = nd.sizes[i];
      if (nd.dir === "h") walk(c, x + off * rw, y, rw * f, rh);
      else walk(c, x, y + off * rh, rw, rh * f);
      off += f;
    });
  };
  walk(tree, 0, 0, w, h);
  return `<svg class="layout-icon" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none" stroke="currentColor" stroke-width="1">${rects.join("")}</svg>`;
}

/** Readable name of a layout for the command palette ("2×2 grid", "3 side by side"...). */
export function layoutName(id: string): string {
  const t = parseLayout(id);
  const n = countLeaves(t);
  if (t.kind === "leaf") return "1 chart";
  const leaves = (nd: LayoutNode) => nd.kind === "split" && nd.children.every((c) => c.kind === "leaf");
  if (leaves(t)) return `${n} ${t.dir === "h" ? "side by side" : "stacked"}`;
  if (t.dir === "v" && t.children.every((c) => c.kind === "split" && c.dir === "h" && leaves(c))) {
    const cols = (t.children as Extract<LayoutNode, { kind: "split" }>[]).map((c) => c.children.length);
    if (cols.every((c) => c === cols[0])) return `${cols[0]}×${cols.length} grid`;
    return `${n} charts in rows of ${cols.join(" + ")}`;
  }
  if (t.dir === "h" && t.children.every((c) => c.kind === "leaf" || (c.kind === "split" && c.dir === "v" && leaves(c)))) {
    const cols = t.children.map((c) => (c.kind === "leaf" ? 1 : c.children.length));
    return `${n} charts in columns of ${cols.join(" + ")}`;
  }
  const g = LAYOUT_GROUPS.find((x) => x.count === n);
  return `${n} charts, variant ${(g?.layouts.findIndex((l) => l.id === id) ?? 0) + 1}`;
}
