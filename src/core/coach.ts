import type { Sim } from "./engine.js";
import { GROUP_INFO, type Action } from "./types.js";

/**
 * Coached mode. Everything here comes from the scenario itself: its model
 * response (solution), its objectives and the lessons on its traps. No extra
 * content is needed for a scenario to be coached.
 */

export type CoachKind = "good" | "trap" | "on-track" | "at-risk" | "off-path";

export const COACH_LABEL: Record<CoachKind, string> = {
  good: "Good call",
  trap: "Careful",
  "on-track": "On track",
  "at-risk": "At risk",
  "off-path": "Off the model path",
};

export interface CoachNote {
  kind: CoachKind;
  text: string;
}

export interface Hint {
  /** "act": the model response would do this next. "wait": it would wait for news. "done": nothing left. */
  kind: "act" | "wait" | "done";
  action?: Action;
  /** The gentle version: which kind of action, without naming it. */
  nudge: string;
}

function modelSteps(sim: Sim): { id: string; optional: boolean }[] {
  return sim.scenario.solution
    .filter((step) => !/^wait\b/.test(step) && step !== "end")
    .map((step) => ({ id: step.replace(/^\?/, ""), optional: step.startsWith("?") }));
}

/** Is this action one of the model response's steps? */
export function inModel(sim: Sim, actionId: string): boolean {
  return modelSteps(sim).some((s) => s.id === actionId);
}

/** What the model response would do next, from where the player is now. */
export function nextHint(sim: Sim): Hint {
  if (sim.ended) return { kind: "done", nudge: "The exercise is over." };
  const available = new Set(sim.availableActions().map((a) => a.id));
  const remaining = modelSteps(sim).filter((s) => !sim.done.has(s.id) && sim.busy?.action.id !== s.id);
  const next = remaining.find((s) => available.has(s.id));
  if (next) {
    const action = sim.scenario.actions.find((a) => a.id === next.id)!;
    return { kind: "act", action, nudge: `Think about the ${GROUP_INFO[action.group].label.toLowerCase()} actions next.` };
  }
  if (remaining.some((s) => !s.optional)) {
    return { kind: "wait", nudge: "Nothing in the model response can be done right now. Wait for news." };
  }
  return { kind: "done", nudge: "You've covered the model response. End the exercise when you're ready." };
}

/** Which objectives would be met if the exercise ended now. */
export function objectiveState(sim: Sim): boolean[] {
  return sim.scenario.objectives.map((o) => sim.test(o.pass));
}

/**
 * Feedback straight after an action: was it in the model response, was it a
 * trap, and which objectives did it put on track or at risk.
 */
export function coachAfter(sim: Sim, action: Action, before: boolean[]): CoachNote[] {
  const notes: CoachNote[] = [];
  if (action.lesson) notes.push({ kind: "trap", text: action.lesson.replace(/\s+/g, " ").trim() });
  else if (inModel(sim, action.id)) notes.push({ kind: "good", text: "This is part of the model response." });
  else notes.push({ kind: "off-path", text: "This isn't one of the model response's steps. It may still help, but check what else is waiting." });
  const after = objectiveState(sim);
  sim.scenario.objectives.forEach((o, i) => {
    if (!before[i] && after[i]) notes.push({ kind: "on-track", text: o.text });
    if (before[i] && !after[i]) notes.push({ kind: "at-risk", text: o.text });
  });
  return notes;
}

/** Objectives that changed while time passed (after a wait or a real time tick). */
export function coachAfterTime(sim: Sim, before: boolean[]): CoachNote[] {
  const after = objectiveState(sim);
  const notes: CoachNote[] = [];
  sim.scenario.objectives.forEach((o, i) => {
    if (before[i] && !after[i]) notes.push({ kind: "at-risk", text: o.text });
    if (!before[i] && after[i]) notes.push({ kind: "on-track", text: o.text });
  });
  return notes;
}
