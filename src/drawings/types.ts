/**
 * Drawing tools: data model and tool interface.
 *
 * A drawing is a list of anchors in (time, price), so it stays put across
 * timeframes and chart types. Tools turn anchors into pixels through a View.
 */
import type { BarSeries } from "../data/barSeries";
import type { SymbolSpec, Timeframe } from "../data/types";
import type { InputDef } from "../indicators/types";

export interface Anchor {
  /** Unix seconds (may be past the last bar). */
  t: number;
  p: number;
}

export type Props = Record<string, string | number | boolean>;

export interface Drawing {
  id: string;
  tool: string;
  points: Anchor[];
  props: Props;
  locked?: boolean;
  hidden?: boolean;
}

/** Pixel mapping and context for one chart's price pane. */
export interface View {
  ctx: CanvasRenderingContext2D;
  /** Device pixel ratio. */
  r: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  barSpacing: number;
  /** Anchor time -> x. */
  x(t: number): number;
  /** Fractional bar index under x. */
  ix(x: number): number;
  y(p: number): number;
  p(y: number): number;
  /** Fractional bar index for a time, and the time of a (fractional) bar index. */
  index(t: number): number;
  time(idx: number): number;
  bars: BarSeries;
  tf: Timeframe;
  spec: SymbolSpec;
  tz: string;
  font: string;
  fmtPrice(p: number): string;
}

export interface Handle {
  x: number;
  y: number;
  /** Anchor index, or a tool-specific id for virtual handles (rectangle corners...). */
  id: number;
}

export interface DrawState {
  selected: boolean;
  hovered: boolean;
  creating: boolean;
}

export interface ToolDef {
  id: string;
  name: string;
  /** Toolbar group and menu section. */
  group: string;
  section: string;
  /** SVG path(s), 24x24, stroked. */
  icon: string;
  hotkey?: string;
  /** Clicks needed to place it (0 = open-ended: click points, finish with double-click or Enter). */
  anchors: number;
  /** Drawn by dragging (brush, highlighter): every mouse move adds a point. */
  freehand?: boolean;
  /** Open-ended tools: clicking near the first point closes the shape (polyline). */
  closeOnFirst?: boolean;
  /** Sets props from the toolbar state when placed (e.g. the chosen icon). */
  initProps?(props: Props): void;
  /** Settings (color, width, levels...). Ids "color", "width", "style" feed the floating style bar. */
  props: InputDef[];
  draw(v: View, d: Drawing, s: DrawState): void;
  /** Distance in px from (x, y) to the drawing's body; Infinity if far. */
  hit(v: View, d: Drawing, x: number, y: number): number;
  /** Handles shown when selected (default: the anchors). */
  handles?(v: View, d: Drawing): Handle[];
  /** Moves a handle to anchor `a` (default: replaces that anchor). */
  moveHandle?(d: Drawing, id: number, a: Anchor, v: View): void;
  /** While creating: fills anchors not placed yet from the ones that are (e.g. position tool). */
  preview?(d: Drawing, placed: number, v: View): void;
  /** Prices to tag on the price axis (horizontal lines, selected anchors). */
  axisPrices?(d: Drawing): number[];
  /** Tools that add an indicator instead of a drawing (anchored VWAP...). */
  action?: { indicator: string; inputs(points: Anchor[], tz: string): Record<string, string> };
  /** Opens its settings right after placing (text). */
  editOnCreate?: boolean;
}
