import { describe, expect, it } from "vitest";
import { appendReading, batteryPercent, chargingTrend, smoothedVoltage } from "../src/lib/battery";
import { generateToken, safeEqual, sha256Hex } from "../src/lib/tokens";

// The device's real readings on 2026-11-17: steady about 8.05 V with dips
// (7.78, 7.63, 7.96) while it was running on battery, not charging.
const REAL = [
  8.08, 8.05, 8.07, 8.06, 8.06, 8.06, 8.06, 8.05, 8.05, 8.05, 8.04, 8.05, 8.05, 8.04, 8.06, 7.78,
  7.63, 7.96, 8.06, 8.04,
];

describe("smoothedVoltage (median)", () => {
  it("ignores a dip, so the percent does not jump", () => {
    expect(smoothedVoltage([8.05, 8.06, 7.63, 8.05, 8.04])).toBe(8.05);
    expect(smoothedVoltage([8.2])).toBe(8.2);
    // Every window of the real readings gives the same few percent.
    const pcts = new Set<number>();
    for (let i = 9; i <= REAL.length; i++)
      pcts.add(batteryPercent(smoothedVoltage(REAL.slice(0, i))));
    expect(Math.max(...pcts) - Math.min(...pcts)).toBeLessThanOrEqual(1);
  });
});

describe("batteryPercent", () => {
  it("maps 2S 6.6 V to 0 % and 8.4 V to 100 %, clamped", () => {
    expect(batteryPercent(6.6)).toBe(0);
    expect(batteryPercent(8.4)).toBe(100);
    expect(batteryPercent(7.5)).toBe(50);
    expect(batteryPercent(5)).toBe(0);
    expect(batteryPercent(9)).toBe(100);
  });

  it("supports one cell", () => {
    expect(batteryPercent(3.75, 1)).toBe(50);
  });
});

describe("chargingTrend", () => {
  const T = 1_800_000_000_000;
  /** Readings every 20 s (the heartbeat), oldest first. */
  const timed = (volts: number[], every = 20_000) => ({
    volts,
    times: volts.map((_, i) => T + i * every),
  });
  const ramp = (start: number, step: number, n = 30) =>
    Array.from({ length: n }, (_, i) => start + i * step);

  it("detects charging, discharging, full and steady over 10 min", () => {
    expect(chargingTrend(timed(ramp(7.5, 0.005)))).toBe("Charging"); // +0.1 V
    expect(chargingTrend(timed(ramp(7.9, -0.005)))).toBe("Discharging");
    expect(chargingTrend(timed(ramp(8.25, 0)))).toBe("Full"); // 4.12 V per cell
    expect(chargingTrend(timed(ramp(7.6, 0)))).toBe("Steady");
  });

  it("keeps the previous status until the history spans 5 min", () => {
    expect(chargingTrend(timed([7.6]))).toBe("Steady");
    expect(chargingTrend(timed(ramp(7.5, 0.02, 10)), "Discharging")).toBe("Discharging"); // 3 min
  });

  it("holds Charging while slow charging barely rises, and drops it when the voltage falls", () => {
    const slow = timed(ramp(7.7, 0.0005, 60)); // +0.03 V in 20 min: under the rise threshold
    expect(chargingTrend(slow)).toBe("Steady");
    expect(chargingTrend(slow, "Charging")).toBe("Charging");
    expect(chargingTrend(timed(ramp(7.8, -0.002, 60)), "Charging")).toBe("Discharging"); // -0.06 V between halves
    expect(chargingTrend(timed(ramp(8.22, 0, 60)), "Charging")).toBe("Full");
  });

  it("does not call dips leaving the window charging (real readings)", () => {
    expect(chargingTrend(timed(REAL))).toBe("Steady");
    expect(chargingTrend(timed([...REAL, 8.05, 8.06, 8.05, 8.04, 8.06]))).toBe("Steady");
  });
});

describe("charging over time (sun on, slow charge, sun off)", () => {
  it("shows Charging soon after the sun hits the panel and keeps it until the sun is gone", () => {
    const T = 1_800_000_000_000;
    let r = { volts: [] as number[], times: [] as number[] };
    let status: ReturnType<typeof chargingTrend> | null = null;
    const seen: string[] = [];
    for (let s = 0; s <= 80 * 60; s += 20) {
      const min = s / 60;
      // On battery 7.80 V; sun at 10 min (+0.08 V step, then +0.01 V per 10 min); sun gone at 50 min.
      const v = min < 10 ? 7.8 : min < 50 ? 7.88 + (min - 10) * 0.001 : 7.84;
      const next = appendReading(r, v, T + s * 1000);
      r = { volts: next.volts, times: next.times };
      status = chargingTrend(r, next.fresh ? null : status);
      const label = `${status}@${Math.floor(min)}`;
      if (!seen.at(-1)?.startsWith(status)) seen.push(label);
    }
    expect(seen.map((x) => x.split("@")[0])).toEqual([
      "Steady",
      "Charging",
      "Discharging",
      "Steady",
    ]);
    const at = (st: string) => Number(seen.find((x) => x.startsWith(st))!.split("@")[1]);
    expect(at("Charging")).toBeLessThanOrEqual(13); // within 3 min of the sun
    expect(at("Discharging")).toBeLessThanOrEqual(58); // within 8 min of the sun going
  });
});

describe("appendReading", () => {
  const T = 1_800_000_000_000;
  it("keeps only the last 30 min, so a device that was off starts fresh", () => {
    const old = {
      volts: [8.18, 8.19, 8.18],
      times: [T - 6 * 86_400_000, T - 6 * 86_400_000 + 20_000, T - 6 * 86_400_000 + 40_000],
    };
    const r = appendReading(old, 8.03, T);
    expect(r).toEqual({ volts: [8.03], times: [T], fresh: true });
    const r2 = appendReading(r, 8.04, T + 20_000);
    expect(r2.volts).toEqual([8.03, 8.04]);
    expect(r2.fresh).toBe(false);
  });

  it("drops a history stored without times and caps the size", () => {
    expect(appendReading({ volts: [8, 8, 8], times: [] }, 7.9, T).volts).toEqual([7.9]);
    let r = { volts: [] as number[], times: [] as number[] };
    for (let i = 0; i < 200; i++) r = appendReading(r, 8, T + i * 5_000);
    expect(r.volts).toHaveLength(120);
  });
});

describe("tokens", () => {
  it("generates unique URL-safe tokens and compares hashes safely", () => {
    const a = generateToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateToken()).not.toBe(a);
    expect(safeEqual(sha256Hex(a), sha256Hex(a))).toBe(true);
    expect(safeEqual(sha256Hex(a), sha256Hex("x"))).toBe(false);
  });
});
