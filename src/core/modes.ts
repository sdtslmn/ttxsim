/**
 * How a run is played. Difficulty and pace are independent: a hard run can be
 * real time, a coached run can be a team session. The daily challenge is a
 * standard, turn by turn run of the day's scenario.
 */
export type Difficulty = "standard" | "coached" | "hard";

export interface PlayMode {
  difficulty: Difficulty;
  /** The clock runs on its own instead of moving only when the player acts. */
  realtime: boolean;
  /** Real time only: exercise minutes per real minute. */
  speed: number;
  /** The day (YYYY-MM-DD, UTC) of a daily challenge run. */
  daily?: string;
  /** Coached only: how many times the player went back a step. */
  undos: number;
  /** Coached only: how many hints were revealed. */
  hints: number;
}

export const DEFAULT_MODE: PlayMode = { difficulty: "standard", realtime: false, speed: 20, undos: 0, hints: 0 };

export const DIFFICULTY_INFO: Record<Difficulty, { label: string; help: string }> = {
  standard: { label: "Standard", help: "Measures, plant status and objectives on screen. Lessons in the debrief." },
  coached: {
    label: "Coached",
    help: "A hint when you want one, feedback on each choice straight away, and a way to go back a step. Coached runs don't count toward your best scores.",
  },
  hard: {
    label: "Hard",
    help: "No measures, no plant status and no objectives until the debrief. Actions aren't sorted into groups, and you can't wait for the next message: you choose how long to wait.",
  },
};

/** Real time speeds, as exercise minutes per real minute. */
export const SPEEDS: { value: number; label: string }[] = [
  { value: 60, label: "Fast: an exercise hour in 1 minute" },
  { value: 20, label: "Normal: an exercise hour in 3 minutes" },
  { value: 10, label: "Slow: an exercise hour in 6 minutes" },
];

export function speedLabel(speed: number): string {
  return SPEEDS.find((s) => s.value === speed)?.label ?? `${speed} exercise minutes per real minute`;
}

/** One line for reports and the debrief, or "" for a standard turn by turn run. */
export function modeLabel(m: PlayMode): string {
  const parts: string[] = [];
  if (m.daily) parts.push(`Daily challenge, ${m.daily}`);
  if (m.difficulty !== "standard") {
    let level = DIFFICULTY_INFO[m.difficulty].label;
    if (m.difficulty === "coached") {
      const extras = [m.hints ? `${m.hints} hint${m.hints === 1 ? "" : "s"}` : "", m.undos ? `${m.undos} step${m.undos === 1 ? "" : "s"} taken back` : ""].filter(Boolean);
      if (extras.length) level += ` (${extras.join(", ")})`;
    }
    parts.push(level);
  }
  if (m.realtime) parts.push(`real time, ${speedLabel(m.speed).replace(/^\w+: /, "")}`);
  return parts.join("; ");
}
