import {
  BATTERY_CELL_EMPTY_V,
  BATTERY_CELL_SPAN_V,
  BATTERY_SERIES_CELLS,
  BATTERY_SMOOTH_SAMPLES,
  CHARGING_FULL_PER_CELL_V,
  CHARGING_HOLD_FALL_PER_CELL_V,
  CHARGING_MIN_SPAN_S,
  CHARGING_RISE_PER_CELL_V,
  CHARGING_WINDOW_S,
  RECENT_VOLTAGES_CAP,
} from "../config";

export type ChargingStatus = "Charging" | "Full" | "Discharging" | "Steady";

/** Percent = (Vpack − 3.3·N) / (0.9·N), clamped 0 to 100. */
export function batteryPercent(packVoltage: number, cells = BATTERY_SERIES_CELLS): number {
  const pct =
    ((packVoltage - BATTERY_CELL_EMPTY_V * cells) / (BATTERY_CELL_SPAN_V * cells)) * 100;
  return Math.round(Math.min(100, Math.max(0, pct)));
}

export interface Readings {
  volts: number[];
  /** Server time of each reading, ms; same length as volts. */
  times: number[];
}

/**
 * Adds a reading and keeps only the last CHARGING_WINDOW_S. A history without
 * matching times (stored before 2026-12-03) is dropped, so `fresh` tells the
 * caller not to trust the previous charging status.
 */
export function appendReading(
  prev: Readings,
  v: number,
  nowMs: number,
  cap = RECENT_VOLTAGES_CAP,
): Readings & { fresh: boolean } {
  const valid = prev.times.length === prev.volts.length && prev.volts.length > 0;
  const from = nowMs - CHARGING_WINDOW_S * 1000;
  const keep = valid ? prev.times.map((t, i) => [t, prev.volts[i]!] as const).filter(([t]) => t >= from) : [];
  const all = [...keep, [nowMs, v] as const].slice(-cap);
  return { times: all.map(([t]) => t), volts: all.map(([, x]) => x), fresh: keep.length === 0 };
}

/** The middle value: one dipped or spiked reading cannot move it. */
export function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Median of the newest [samples] readings, for a steady batteryPercent. */
export function smoothedVoltage(
  recent: readonly number[],
  samples = BATTERY_SMOOTH_SAMPLES,
): number {
  return median(recent.slice(-samples));
}

/**
 * Medians of the older and newer half of the last 30 min of readings (medians,
 * so a single dip cannot fake a trend). A rise means Charging and a fall
 * Discharging. Charging is then held while the voltage does not fall, because a
 * pack charging slowly in the flat middle of its curve barely rises; Full is a
 * flat voltage at the full level. Too short a history keeps the previous status.
 */
export function chargingTrend(
  r: Readings,
  prev: ChargingStatus | null = null,
  cells = BATTERY_SERIES_CELLS,
): ChargingStatus {
  const n = r.volts.length;
  const span = n > 0 ? r.times[n - 1]! - r.times[0]! : 0;
  if (n < 6 || span < CHARGING_MIN_SPAN_S * 1000) return prev ?? "Steady";
  const k = Math.floor(n / 2);
  const older = median(r.volts.slice(0, k));
  const newer = median(r.volts.slice(-k));
  const delta = newer - older;
  const eps = 1e-9; // float noise at a threshold counts as reaching it
  const full = newer >= CHARGING_FULL_PER_CELL_V * cells - eps;
  if (delta >= CHARGING_RISE_PER_CELL_V * cells - eps) return "Charging";
  if (delta <= -CHARGING_RISE_PER_CELL_V * cells + eps) return "Discharging";
  const charging = prev === "Charging" || prev === "Full";
  if (charging && delta > -CHARGING_HOLD_FALL_PER_CELL_V * cells) return full ? "Full" : "Charging";
  return full ? "Full" : "Steady";
}
