import { COMMUNITY } from "./defs/community";
import { B3AR_DEFS } from "./defs/b3ar";
import { BOOK_DEFS } from "./defs/book";
import { cvdHeatmapDef } from "./defs/cvdHeatmap";
import { MARKET_PROFILE_DEFS } from "./defs/marketProfile";
import { FOOTPRINT_DEFS } from "./defs/footprint";
import { largeDeltaBubblesDef } from "./defs/largeDeltaBubbles";
import { LEVELS } from "./defs/levels";
import { MOMENTUM } from "./defs/momentum";
import { MOVING_AVERAGES } from "./defs/movingAverages";
import { MTF } from "./defs/mtf";
import { ORDER_FLOW } from "./defs/orderflow";
import { PATTERN_DEFS } from "./defs/patterns";
import { PROFILES } from "./defs/profiles";
import { STATS } from "./defs/stats";
import { STRUCTURE } from "./defs/structure";
import { TREND } from "./defs/trend";
import { VOLATILITY } from "./defs/volatility";
import { VOLUME } from "./defs/volume";
import { enhance } from "./enhance";
import type { IndicatorDef } from "./types";
import { scripts } from "../chartscript/scripts";

// Every indicator with a length setting also gets Enhancements (signal line, adaptive length).
export const INDICATORS: IndicatorDef[] = [...MOVING_AVERAGES, ...TREND, ...MOMENTUM, ...VOLATILITY, ...VOLUME, ...PROFILES, ...ORDER_FLOW, ...FOOTPRINT_DEFS, largeDeltaBubblesDef, cvdHeatmapDef, ...BOOK_DEFS, ...MARKET_PROFILE_DEFS, ...LEVELS, ...STATS, ...STRUCTURE, ...PATTERN_DEFS, ...MTF, ...COMMUNITY, ...B3AR_DEFS].map(enhance);

export const CATEGORIES = [...new Set(INDICATORS.map((d) => d.category))];

const byId = new Map(INDICATORS.map((d) => [d.id, d]));
/** A built-in indicator, or one of the user's Chartscript scripts ("cs:<id>"). */
export const findIndicator = (id: string) => byId.get(id) ?? scripts.defFor(id);
