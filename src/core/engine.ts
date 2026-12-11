import { evaluate, isTrue, parse, type Node, type Value } from "./expr.js";
import { genericInjects, type Decision, type Member, type VoteOption } from "./facilitator.js";
import { DEFAULT_MODE, type PlayMode } from "./modes.js";
import { GROUPS, type Action, type Effects, type Group, type Inject, type Objective, type Phase, type Scenario, type StatusItem, type TextVariant, type Tone } from "./types.js";

export const NOT_YET = 99999;

export interface Delivered {
  inject: Inject;
  time: number;
  body: string;
  read: boolean;
}

export type LogKind = "inject" | "action" | "rule" | "phase" | "system" | "end";

export interface LogEntry {
  time: number;
  kind: LogKind;
  title: string;
  text?: string;
  /** Action group or inject id, for display. */
  ref?: string;
}

export interface ActResult {
  ok: boolean;
  error?: string;
  action?: Action;
  text?: string;
  events: LogEntry[];
}

export interface DecideMeta {
  by?: string;
  rationale?: string;
  vote?: VoteOption[];
}

/** Everything a player or facilitator did, in order, so a run can be replayed or taken back a step. */
export type Command =
  | { kind: "act"; id: string }
  | { kind: "decide"; id: string; meta: DecideMeta }
  | { kind: "wait"; minutes?: number }
  | { kind: "push"; id: string }
  | { kind: "custom"; from: string; subject: string; body: string; via: Inject["via"] }
  | { kind: "begin"; id: string; meta?: DecideMeta }
  | { kind: "tick"; minutes: number }
  | { kind: "finish"; text?: string };

export interface Debrief {
  score: number;
  passed: boolean;
  failed: boolean;
  endText: string;
  time: number;
  objectives: { objective: Objective; passed: boolean }[];
  meters: { id: string; label: string; start: number; value: number; good: "high" | "low" }[];
  lessons: { action: Action; text: string }[];
  groups: Record<Group, number>;
  actionsTaken: number;
}

export class Sim {
  readonly scenario: Scenario;
  time = 0;
  meters: Record<string, number> = {};
  flags = new Set<string>();
  /** Action or inject id -> minute it completed or arrived. */
  done = new Map<string, number>();
  inbox: Delivered[] = [];
  log: LogEntry[] = [];
  ended = false;
  failed = false;
  endText = "";
  /** Discussion phases reached, in order. */
  phases: { phase: Phase; time: number }[] = [];
  /** Player or team notes, by phase id. */
  notes: Record<string, string> = {};
  /** Team mode: who is playing which seat. Empty for solo play. */
  team: Member[] = [];
  /** Team mode: decisions with who made them, why, and any vote. */
  decisions: Decision[] = [];
  /** Injects the facilitator pushed, in order. */
  pushed: { time: number; id: string; subject: string; custom: boolean }[] = [];
  /** How this run is played. */
  mode: PlayMode = { ...DEFAULT_MODE };
  /** Real time: the action the team is working on, and when it finishes. */
  busy?: { action: Action; start: number; end: number };
  /** Every command so far, for replay and undo. */
  journal: Command[] = [];
  private depth = 0;
  private customCount = 0;
  private fired = new Set<string>();
  private cache = new Map<string, Node>();
  private pending: LogEntry[] = [];

  constructor(scenario: Scenario) {
    this.scenario = scenario;
    for (const m of scenario.meters) this.meters[m.id] = m.start;
    for (const f of scenario.initialFlags ?? []) this.flags.add(f);
    this.deliverDue();
    this.settle();
    this.flush();
  }

  // ---- conditions -------------------------------------------------------

  private resolve = (name: string): Value => {
    if (name === "time") return this.time;
    if (name in this.meters) return this.meters[name];
    const dot = name.indexOf(".");
    if (dot > 0) {
      const ns = name.slice(0, dot);
      const id = name.slice(dot + 1);
      if (ns === "did" || ns === "seen") return this.done.has(id);
      if (ns === "at") return this.done.get(id) ?? NOT_YET;
    }
    return this.flags.has(name);
  };

  test(src: string | undefined): boolean {
    if (src === undefined || src.trim() === "") return true;
    let node = this.cache.get(src);
    if (!node) {
      node = parse(src);
      this.cache.set(src, node);
    }
    return isTrue(evaluate(node, this.resolve));
  }

  pick(variants: TextVariant[]): string {
    for (const v of variants) if (this.test(v.when)) return v.text;
    return variants.length ? variants[variants.length - 1].text : "";
  }

  // ---- what the player can do ------------------------------------------

  availableActions(): Action[] {
    if (this.ended) return [];
    return this.scenario.actions
      .filter((a) => (a.repeatable || !this.done.has(a.id)) && a.id !== this.busy?.action.id && this.test(a.when))
      .sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group));
  }

  findAction(ref: string): Action | undefined {
    const list = this.availableActions();
    if (/^\d+$/.test(ref)) return list[Number(ref) - 1];
    return list.find((a) => a.id === ref);
  }

  act(ref: string): ActResult {
    return this.run({ kind: "act", id: ref }, () => this.actNow(ref), (r) => !!r.action);
  }

  private actNow(ref: string): ActResult {
    if (this.ended) return { ok: false, error: "The exercise has ended.", events: [] };
    if (this.busy) return { ok: false, error: `Your team is still working on: ${this.busy.action.label}`, events: [] };
    const action = this.findAction(ref);
    if (!action) return { ok: false, error: this.unavailable(ref), events: [] };
    const logStart = this.log.length;
    this.advance(action.takes);
    if (this.ended) {
      this.flush();
      return { ok: false, action, error: "The exercise ended before that action could finish.", events: this.log.slice(logStart) };
    }
    const text = this.complete(action);
    this.flush();
    return { ok: true, action, text, events: this.log.slice(logStart) };
  }

  private unavailable(ref: string): string {
    const exists = this.scenario.actions.find((a) => a.id === ref);
    return exists
      ? this.done.has(exists.id) && !exists.repeatable
        ? "You have already done that."
        : "That action is not available right now."
      : `There is no action "${ref}". Type actions to see what you can do.`;
  }

  /** An action's time has passed: record it and apply its result. */
  private complete(action: Action): string {
    this.done.set(action.id, this.time);
    const text = this.pick(action.result);
    this.pending.push({ time: this.time, kind: "action", title: action.label, text, ref: action.group });
    this.apply(action.effects, action.label);
    this.settle();
    this.checkLimit();
    return text;
  }

  /**
   * Real time: start an action. The clock keeps running; the action's result
   * arrives when its time has passed (see tick). One action at a time.
   */
  begin(ref: string, meta?: DecideMeta): ActResult {
    return this.run(
      { kind: "begin", id: ref, meta },
      () => {
        if (this.ended) return { ok: false, error: "The exercise has ended.", events: [] };
        if (this.busy) return { ok: false, error: `Your team is still working on: ${this.busy.action.label}`, events: [] };
        const action = this.findAction(ref);
        if (!action) return { ok: false, error: this.unavailable(ref), events: [] };
        this.busy = { action, start: this.time, end: this.time + action.takes };
        if (meta) this.recordDecision(this.time, action, meta);
        return { ok: true, action, events: [] };
      },
      (r) => r.ok,
    );
  }

  /** Real time: let the clock run on by some minutes, finishing the current action when its time comes. */
  tick(minutes = 1): LogEntry[] {
    return this.run({ kind: "tick", minutes }, () => {
      if (this.ended) return [];
      const logStart = this.log.length;
      for (let i = 0; i < minutes && !this.ended; i++) this.step();
      this.flush();
      return this.log.slice(logStart);
    });
  }

  /** One minute on, and the current action finished if its time has come. */
  private step(): void {
    this.advance(1);
    if (this.ended) {
      this.busy = undefined;
      return;
    }
    if (this.busy && this.time >= this.busy.end) {
      const a = this.busy.action;
      this.busy = undefined;
      this.complete(a);
    }
  }

  /** Run a public command and write it to the journal (nested calls are not written twice). */
  private run<T>(cmd: Command, fn: () => T, keep: (r: T) => boolean = () => true): T {
    const top = this.depth === 0;
    this.depth++;
    try {
      const r = fn();
      if (top && keep(r)) {
        const last = this.journal[this.journal.length - 1];
        if (cmd.kind === "tick" && last?.kind === "tick") last.minutes += cmd.minutes;
        else this.journal.push(cmd);
      }
      return r;
    } finally {
      this.depth--;
    }
  }

  /** Play a journal again on a fresh copy of the scenario. */
  static replay(scenario: Scenario, journal: Command[], setup: { team?: Member[]; mode?: PlayMode } = {}): Sim {
    const sim = new Sim(scenario);
    if (setup.team) sim.team = setup.team.map((m) => ({ ...m }));
    if (setup.mode) sim.mode = { ...setup.mode };
    for (const c of journal) {
      if (c.kind === "act") sim.act(c.id);
      else if (c.kind === "decide") sim.decide(c.id, c.meta);
      else if (c.kind === "wait") sim.wait(c.minutes);
      else if (c.kind === "push") sim.push(c.id);
      else if (c.kind === "custom") sim.pushCustom(c.from, c.subject, c.body, c.via);
      else if (c.kind === "begin") sim.begin(c.id, c.meta);
      else if (c.kind === "tick") sim.tick(c.minutes);
      else sim.finish(c.text);
    }
    return sim;
  }

  /** Coached play: the same run without its last command. Notes are kept. */
  undo(): Sim | undefined {
    if (!this.journal.length) return undefined;
    const back = Sim.replay(this.scenario, this.journal.slice(0, -1), { team: this.team, mode: { ...this.mode, undos: this.mode.undos + 1 } });
    back.notes = { ...this.notes };
    return back;
  }

  /**
   * Take an action as a team decision, recording who decided, why, and the vote if there was one.
   * The decision is logged at the time it was made, before the action's own time passes.
   */
  decide(ref: string, meta: DecideMeta = {}): ActResult {
    return this.run(
      { kind: "decide", id: ref, meta },
      () => {
        const at = this.time;
        const r = this.actNow(ref);
        if (r.action) this.recordDecision(at, r.action, meta);
        return r;
      },
      (r) => !!r.action,
    );
  }

  private recordDecision(time: number, action: Action, meta: DecideMeta): void {
    this.decisions.push({
      time,
      action: action.id,
      label: action.label,
      by: meta.by?.trim() || undefined,
      rationale: meta.rationale?.trim() || undefined,
      vote: meta.vote?.length ? meta.vote : undefined,
    });
  }

  /** Optional injects the facilitator can push now: the scenario's own, then the generic ones. */
  pushable(): Inject[] {
    if (this.ended) return [];
    const own = this.scenario.injects.filter((i) => i.optional && !this.done.has(i.id) && this.test(i.when));
    const generic = genericInjects(this.scenario).filter((i) => !this.done.has(i.id));
    return [...own, ...generic];
  }

  /** Facilitator: deliver an optional inject now. */
  push(id: string): LogEntry[] {
    return this.run(
      { kind: "push", id },
      () => {
        const inj = this.pushable().find((i) => i.id === id);
        return inj ? this.pushInject(inj, false) : [];
      },
      (r) => r.length > 0,
    );
  }

  /** Facilitator: send a message written on the spot. It has no effect on the score. */
  pushCustom(from: string, subject: string, body: string, via: Inject["via"] = "chat"): LogEntry[] {
    return this.run({ kind: "custom", from, subject, body, via }, () => this.customNow(from, subject, body, via), (r) => r.length > 0);
  }

  private customNow(from: string, subject: string, body: string, via: Inject["via"]): LogEntry[] {
    if (this.ended || !subject.trim()) return [];
    this.customCount += 1;
    const inj: Inject = {
      id: `facilitator_${this.customCount}`,
      from: from.trim() || "Facilitator",
      via,
      subject: subject.trim(),
      body: [{ text: body.trim() || subject.trim() }],
      effects: { set: [], clear: [], meters: {}, inject: [] },
      optional: true,
    };
    return this.pushInject(inj, true);
  }

  private pushInject(inj: Inject, custom: boolean): LogEntry[] {
    const logStart = this.log.length;
    this.pushed.push({ time: this.time, id: inj.id, subject: inj.subject, custom });
    this.deliver(inj);
    this.settle();
    this.flush();
    return this.log.slice(logStart);
  }

  /** Let time pass. With no argument, wait until something new arrives (at most 60 minutes). */
  wait(minutes?: number): LogEntry[] {
    return this.run({ kind: "wait", minutes }, () => {
      if (this.ended) return [];
      const logStart = this.log.length;
      if (minutes === undefined) {
        const before = this.inbox.length;
        const until = Math.min(this.time + 60, this.scenario.limit);
        while (!this.ended && this.time < until && this.inbox.length === before) this.step();
      } else {
        const n = Math.max(1, Math.round(minutes));
        for (let i = 0; i < n && !this.ended; i++) this.step();
      }
      this.flush();
      return this.log.slice(logStart);
    });
  }

  /** End the exercise now. */
  finish(text = "You ended the exercise."): void {
    this.run({ kind: "finish", text }, () => {
      if (this.ended) return;
      this.busy = undefined;
      this.end("close", text);
      this.flush();
    });
  }

  markRead(index: number): void {
    const item = this.inbox[index];
    if (item) item.read = true;
  }

  unread(): number {
    return this.inbox.filter((d) => !d.read).length;
  }

  // ---- time ---------------------------------------------------------------

  private advance(minutes: number): void {
    const target = this.time + minutes;
    while (!this.ended && this.time < target) {
      this.time++;
      this.deliverDue();
      for (const r of this.scenario.rules) {
        if (this.ended) break;
        if (r.every && this.time % r.every === 0 && this.test(r.when)) {
          if (r.text) this.pending.push({ time: this.time, kind: "rule", title: r.text, ref: r.id });
          this.apply(r.effects, r.text ?? "");
        }
      }
      this.settle();
      this.checkLimit();
    }
  }

  private checkLimit(): void {
    if (!this.ended && this.time >= this.scenario.limit) {
      this.end("close", "Time is up. The exercise ends here and your response is scored as it stands.");
    }
  }

  private deliverDue(): void {
    for (const inj of this.scenario.injects) {
      if (inj.optional) continue;
      if (inj.at !== undefined && inj.at <= this.time && !this.done.has(inj.id) && this.test(inj.when)) this.deliver(inj);
    }
    for (const ph of this.scenario.phases) {
      if (ph.at !== undefined && ph.at <= this.time && !this.phaseReached(ph.id) && this.test(ph.when)) this.reachPhase(ph);
    }
  }

  phaseReached(id: string): boolean {
    return this.phases.some((p) => p.phase.id === id);
  }

  private reachPhase(ph: Phase): void {
    this.phases.push({ phase: ph, time: this.time });
    this.pending.push({ time: this.time, kind: "phase", title: ph.title, ref: ph.id });
  }

  /** Save notes for a discussion phase. */
  setNote(phaseId: string, text: string): void {
    if (text.trim()) this.notes[phaseId] = text;
    else delete this.notes[phaseId];
  }

  /** Current value of each status indicator. */
  statusNow(): { item: StatusItem; text: string; tone: Tone }[] {
    return this.scenario.status.map((item) => {
      const st = item.states.find((x) => this.test(x.when)) ?? item.states[item.states.length - 1];
      return { item, text: st.text, tone: st.tone };
    });
  }

  /** Fire condition-based injects and one-shot rules until nothing else changes. */
  private settle(): void {
    for (let pass = 0; pass < 25 && !this.ended; pass++) {
      let changed = false;
      for (const inj of this.scenario.injects) {
        if (this.ended) break;
        if (!inj.optional && inj.at === undefined && !this.done.has(inj.id) && this.test(inj.when)) {
          this.deliver(inj);
          changed = true;
        }
      }
      for (const ph of this.scenario.phases) {
        if (ph.at === undefined && !this.phaseReached(ph.id) && this.test(ph.when)) {
          this.reachPhase(ph);
          changed = true;
        }
      }
      for (const r of this.scenario.rules) {
        if (this.ended) break;
        if (!r.every && !this.fired.has(r.id) && this.test(r.when)) {
          this.fired.add(r.id);
          if (r.text) this.pending.push({ time: this.time, kind: "rule", title: r.text, ref: r.id });
          this.apply(r.effects, r.text ?? "");
          changed = true;
        }
      }
      if (!changed) return;
    }
  }

  private deliver(inj: Inject): void {
    this.done.set(inj.id, this.time);
    const body = this.pick(inj.body);
    this.inbox.push({ inject: inj, time: this.time, body, read: false });
    this.pending.push({ time: this.time, kind: "inject", title: `${inj.from}: ${inj.subject}`, ref: inj.id });
    this.apply(inj.effects, inj.subject);
  }

  private apply(e: Effects, source: string): void {
    for (const f of e.set) this.flags.add(f);
    for (const f of e.clear) this.flags.delete(f);
    for (const [m, delta] of Object.entries(e.meters)) {
      if (m in this.meters) this.meters[m] = Math.max(0, Math.min(100, this.meters[m] + delta));
    }
    for (const id of e.inject) {
      const inj = this.scenario.injects.find((i) => i.id === id);
      if (inj && !this.done.has(id)) this.deliver(inj);
    }
    if (e.end) this.end(e.end.outcome, e.end.text ?? (e.end.outcome === "fail" ? source : "You closed the incident."));
  }

  private end(outcome: "close" | "fail", text: string): void {
    if (this.ended) return;
    this.ended = true;
    this.failed = outcome === "fail";
    this.endText = text;
    this.pending.push({ time: this.time, kind: "end", title: outcome === "fail" ? "The exercise ended badly" : "The exercise has ended", text, ref: outcome });
  }

  private flush(): void {
    this.log.push(...this.pending);
    this.pending = [];
  }

  // ---- scoring --------------------------------------------------------------

  debrief(): Debrief {
    const objectives = this.scenario.objectives.map((objective) => ({ objective, passed: this.test(objective.pass) }));
    const total = objectives.reduce((s, o) => s + o.objective.weight, 0);
    const got = objectives.reduce((s, o) => s + (o.passed ? o.objective.weight : 0), 0);
    const score = total ? Math.round((100 * got) / total) : 0;
    const groups = Object.fromEntries(GROUPS.map((g) => [g, 0])) as Record<Group, number>;
    const lessons: { action: Action; text: string }[] = [];
    let actionsTaken = 0;
    for (const a of this.scenario.actions) {
      if (!this.done.has(a.id)) continue;
      actionsTaken++;
      groups[a.group]++;
      if (a.lesson) lessons.push({ action: a, text: a.lesson });
    }
    return {
      score,
      passed: !this.failed && score >= this.scenario.passMark,
      failed: this.failed,
      endText: this.endText,
      time: this.time,
      objectives,
      meters: this.scenario.meters.map((m) => ({ id: m.id, label: m.label, start: m.start, value: this.meters[m.id], good: m.good })),
      lessons,
      groups,
      actionsTaken,
    };
  }
}

/** Play a scenario's solution (or any list of steps). Used by tests and the validator. */
export function runSteps(scenario: Scenario, steps: string[], prepare?: (sim: Sim) => void): Sim {
  const sim = new Sim(scenario);
  prepare?.(sim);
  for (const step of steps) {
    if (sim.ended) break;
    const w = /^wait(?:\s+(\S+))?$/.exec(step);
    if (w) {
      sim.wait(w[1] === undefined ? undefined : toMinutes(w[1]));
      continue;
    }
    if (step === "end") {
      sim.finish();
      break;
    }
    if (step.startsWith("?")) {
      const id = step.slice(1);
      if (sim.availableActions().some((a) => a.id === id)) sim.act(id);
      continue;
    }
    const r = sim.act(step);
    if (!r.ok) throw new Error(`step "${step}" at ${sim.time} min: ${r.error}`);
  }
  return sim;
}

function toMinutes(s: string): number {
  const m = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m?)?$/.exec(s);
  if (!m) return 30;
  return Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}
