# Chartscript guide (for AI assistants)

Chartscript is FutureCharts' indicator language: TypeScript with Pine Script names. A script runs top to bottom over the whole chart each time it updates. It has no network or file access, and a run that takes over 4 seconds is stopped.

## The model: whole series, not one bar at a time

- A series is a `Float64Array` with one value per bar. Index 0 is the oldest bar and `n - 1` the latest. `NaN` is Pine's `na`.
- `close`, `open`, `ta.ema(...)` and the rest are whole series. There is no implicit "current bar".
- Arithmetic on series doesn't work (`close - open` is a type error). Build a series with `series(i => close[i] - open[i])`.
- History references shift the index: Pine's `close[1]` is `close[i - 1]` (check `i >= 1`, or let NaN propagate).
- Bar-by-bar state (Pine `var`, `varip`, loops that carry values) becomes one `for (let i = 0; i < n; i++)` loop that fills `newSeries()` arrays and plain variables.
- Conditions are `Uint8Array` (1/0) from `ta.crossover` and similar, or arrays you build.

## Script shape

```ts
indicator("Delta Flip", { overlay: true });

const len = input.int(20, "Volume average", { min: 1 });
const mult = input.float(1.5, "Volume multiple", { step: 0.1 });

const avgVol = ta.sma(volume, len);
const flipUp = new Uint8Array(n);
for (let i = 1; i < n; i++) {
  flipUp[i] = delta[i - 1] < 0 && delta[i] > 0 && volume[i] > avgVol[i] * mult ? 1 : 0;
}

plotshape(flipUp, { title: "Flip up", style: "triangleup", location: "belowbar", color: color.green, size: "small" });
```

- Call `indicator()` once, at the top. `overlay: true` draws on the price chart; the default is its own pane.
- Inputs come in the same order as Pine (`defval, title, options`). An input's id is its title in lower case with non-alphanumerics turned into `_` ("Volume average" becomes `volume_average`). `run_script` and `add_indicator` take inputs by these ids.
- Drawing calls: `plot`, `hline`, `fill`, `bgcolor`, `barcolor`, `plotshape`, `label`, `shape`, `box`, `line`. Per-bar colors are arrays of color strings, with `null` for none.
- Labels, boxes, lines and shapes take bar indexes (fractions are fine). Bars past `n - 1` place things in the empty space on the right.
- `log(...)` prints to the run output (the first 200 lines).

## Pine Script conversion checklist

| Pine | Chartscript |
| --- | --- |
| `//@version=6` and `indicator("T", overlay=true)` | `indicator("T", { overlay: true })` |
| `x = input.int(14, "Length", minval=1)` | `const x = input.int(14, "Length", { min: 1 })` |
| `ta.sma(close, 20)` | same |
| `src - src[1]` | `series(i => src[i] - src[i - 1])` or `ta.change(src)` |
| `na(x)`, `nz(x)` | `na(x[i])`, `nz(x[i])` on numbers, inside a loop or `series(...)` |
| `var float lvl = na` and per-bar updates | `let lvl = NaN` before a `for` loop; write `out[i] = lvl` each bar |
| `plot(x, "X", color=c, linewidth=2)` | `plot(x, "X", { color: c, linewidth: 2 })` |
| `color.new(color.red, 70)` | same |
| `bgcolor(cond ? c : na)` | `bgcolor(Array.from(cond, v => v ? c : null))` |
| `plotshape(cond, style=shape.triangleup, location=location.belowbar)` | `plotshape(cond, { style: "triangleup", location: "belowbar" })` |
| `label.new(bar_index, high, "t")` | `label(i, high[i], "t")` inside a loop (call it only on the bars that need one) |
| `box.new(left, top, right, bottom)` | `box(i1, i2, top, bottom, { ... })` |
| `request.security(...)` | not available: ask the user, or compute from the chart's own bars |
| `request.footprint(...)` | `footprint.rows(i)` / `footprint.seconds(i)` for the last `footprintBars` bars |
| `strategy.*` | not available: these are indicators only |
| `alertcondition(cond, "T", "msg")` | `alertcondition(cond, "T", "msg")` with `cond` a series (Uint8Array); alerts can watch it by title |
| `alert("msg")` on a bar | `alert("msg", i)` inside the loop, on the bars that qualify |
| tables (`table.new`) | not available: use labels on the right, past the last bar |

Pine's `ta.*` functions behave the same here: NaN during warm-up, and EMA seeded with an SMA. Pine's `bar_index` is `i` inside a loop, and `last_bar_index` is `n - 1`.

## Order-flow data

`buyVolume`, `sellVolume`, `delta`, `deltaHigh` and `deltaLow` come from real trades on the trade tape. They are NaN on bars before the tape starts, and on sample data they are simulated. `get_bars` shows which bars have them.

## Working method

1. `get_chart` to see what's open, and `get_bars` to look at the data the script will run on.
2. Write the script, then run it with `run_script` on the chart.
3. Work out from the request what the output should be on a few specific bars, and compare that with the returned values. Where a built-in indicator does the same math, add it or compare with `get_indicator_values`. A script that runs isn't necessarily right.
4. Fix errors (they come with line numbers) and mismatches, and run again.
5. `save_script`, then `add_indicator` with id `cs:<script_id>`. Use `chart_snapshot` to check how it looks.
6. Tell the user what you checked and anything you couldn't check (for example, order-flow parts on sample data).
