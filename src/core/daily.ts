import { mulberry32 } from "./load.js";
import type { Debrief } from "./engine.js";
import type { Scenario } from "./types.js";

/**
 * The daily challenge: one scenario and one run number per day, the same for
 * everyone. Days follow UTC so players in different time zones share a day.
 * Every scenario comes up once before any repeats.
 */

/** The first daily challenge. Challenge numbers count from here. */
export const DAILY_START = "2026-12-11";

const DAY = 86_400_000;

export function utcDay(d: Date = new Date()): string {
  return d.toISOString().slice(0, 10);
}

function dayValue(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / DAY);
}

/** 1 on the first day, 2 the next, and so on. */
export function dailyNumber(day: string): number {
  return dayValue(day) - dayValue(DAILY_START) + 1;
}

export function addDays(day: string, n: number): string {
  return new Date((dayValue(day) + n) * DAY).toISOString().slice(0, 10);
}

/** A small, stable hash, so a date always gives the same run number. */
function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface Daily {
  day: string;
  number: number;
  scenario: Scenario;
  /** Run number for scenarios that vary. */
  seed: number;
}

/** Today's challenge from a list of scenarios. */
export function dailyChallenge(list: Scenario[], day: string = utcDay()): Daily {
  const pool = list.filter((s) => s.level !== "custom");
  if (!pool.length) throw new Error("No scenarios for a daily challenge.");
  const n = Math.max(1, dailyNumber(day));
  const cycle = Math.floor((n - 1) / pool.length);
  // Shuffle the pool once per cycle, so each cycle visits every scenario in a new order.
  const rnd = mulberry32(9_173 + cycle * 7_919);
  const order = pool.map((s) => ({ s, k: rnd() })).sort((a, b) => a.k - b.k).map((x) => x.s);
  const scenario = order[(n - 1) % pool.length];
  return { day, number: n, scenario, seed: 1000 + (hash(`ttxsim-${day}`) % 9000) };
}

export interface DailyResult {
  id: string;
  score: number;
  passed: boolean;
  hit: number;
  of: number;
}

/** Days in a row with a finished challenge, counting back from today (or yesterday, if today isn't played yet). */
export function dailyStreak(results: Record<string, DailyResult>, today: string = utcDay()): number {
  let day = results[today] ? today : addDays(today, -1);
  let n = 0;
  while (results[day]) {
    n++;
    day = addDays(day, -1);
  }
  return n;
}

export function dailyResult(id: string, d: Debrief): DailyResult {
  return { id, score: d.score, passed: d.passed, hit: d.objectives.filter((o) => o.passed).length, of: d.objectives.length };
}

/** A line to paste in a team chat. */
export function dailyShareText(daily: { day: string; number: number; title: string }, r: DailyResult, url: string): string {
  return `TTXSim daily #${daily.number} (${daily.day}): ${daily.title}. ${r.score}%, ${r.hit} of ${r.of} objectives${r.passed ? "" : ", not passed"}. ${url}`;
}
