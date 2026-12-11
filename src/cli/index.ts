#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  builtinScenarios,
  CHANNEL_LABELS,
  clockLabel,
  duration,
  elapsedLabel,
  grade,
  GROUP_INFO,
  GROUPS,
  LEVEL_LABELS,
  loadScenario,
  applyTailoring,
  parseTailorArgs,
  tailorSummary,
  variantSummary,
  hasVariation,
  randomSeed,
  DEFAULT_ROLES,
  requestFeedback,
  feedbackMarkdown,
  AI_MODEL,
  memberLabel,
  roleLabel,
  type Member,
  reportMarkdown,
  ScenarioError,
  Sim,
  buildFlow,
  groupLabel,
  mselCsv,
  mselMarkdown,
  overlayPath,
  type LogEntry,
  type Scenario,
  DEFAULT_MODE,
  DIFFICULTY_INFO,
  COACH_LABEL,
  coachAfter,
  coachAfterTime,
  nextHint,
  objectiveState,
  modeLabel,
  dailyChallenge,
  dailyResult,
  dailyShareText,
  dailyStreak,
  type CoachNote,
  type DailyResult,
  type Difficulty,
} from "../core/index.js";
import { bar, c, md, rule } from "./term.js";
import { validate } from "./validate.js";

const VERSION = "0.1.0";

// ---- progress ---------------------------------------------------------------

const progressFile = join(process.env.TTXSIM_HOME ?? join(homedir(), ".ttxsim"), "progress.json");

function loadProgress(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(progressFile, "utf8"));
  } catch {
    return {};
  }
}

function saveProgress(id: string, score: number): void {
  const p = loadProgress();
  if ((p[id] ?? -1) >= score) return;
  p[id] = score;
  try {
    mkdirSync(join(progressFile, ".."), { recursive: true });
    writeFileSync(progressFile, JSON.stringify(p, null, 2));
  } catch {
    // Progress is a convenience. Ignore a read-only home folder.
  }
}

const dailyFile = join(progressFile, "..", "daily.json");

function loadDaily(): Record<string, DailyResult> {
  try {
    return JSON.parse(readFileSync(dailyFile, "utf8"));
  } catch {
    return {};
  }
}

function saveDaily(day: string, r: DailyResult): boolean {
  const all = loadDaily();
  if (all[day]) return false;
  all[day] = r;
  try {
    mkdirSync(join(dailyFile, ".."), { recursive: true });
    writeFileSync(dailyFile, JSON.stringify(all, null, 2));
    return true;
  } catch {
    return false;
  }
}

// ---- state -------------------------------------------------------------------

let scenarios: Scenario[] = [];
let sim: Sim | undefined;
let reported = false;

function say(s = ""): void {
  console.log(s);
}

function header(): string {
  if (!sim) return "";
  const s = sim.scenario;
  return `${c.bold(clockLabel(s, sim.time))} ${c.dim(elapsedLabel(sim.time))}`;
}

function listScenarios(): void {
  const progress = loadProgress();
  let level = "";
  scenarios.forEach((s, i) => {
    if (s.level !== level) {
      level = s.level;
      say();
      say(c.bold(LEVEL_LABELS[s.level]));
    }
    const best = progress[s.id];
    const mark = best === undefined ? "  " : best >= s.passMark ? c.green("✔ ") : c.yellow("· ");
    const num = String(i + 1).padStart(2);
    say(`  ${mark}${num}. ${s.title} ${c.dim(`(about ${s.minutes} min${best !== undefined ? `, best ${best}%` : ""})`)}`);
    say(`        ${c.dim(s.summary)}`);
  });
  say();
  say(`Type ${c.cyan("play 1")} to start, or ${c.cyan("load my-scenario.yaml")} for your own.`);
}

let pendingTeam: Member[] = [];
/** Set by mode=coached|hard on play, or by daily; used by the next start. */
let nextDifficulty: Difficulty = "standard";
let nextDaily: string | undefined;
let hintRevealed = false;
let lastFeedback: string | undefined;
let promptAgain: (() => void) | undefined;

/** Read "by=lead because we have to" from the words after an action. */
function decisionMeta(rest: string[]): { by?: string; rationale?: string } {
  let by: string | undefined;
  const words2: string[] = [];
  for (const w of rest) {
    if (w.startsWith("by=")) {
      const id = w.slice(3);
      const m = sim?.team.find((x) => x.role === id);
      by = m ? memberLabel(m) : DEFAULT_ROLES.some((r) => r.id === id) ? roleLabel(id) : id;
    } else words2.push(w);
  }
  if (words2[0]?.toLowerCase() === "because") words2.shift();
  const rationale = words2.join(" ").trim() || undefined;
  return { by, rationale };
}

function start(s: Scenario): void {
  lastFeedback = undefined;
  sim = new Sim(s);
  sim.team = pendingTeam;
  sim.mode = { ...DEFAULT_MODE, difficulty: nextDifficulty, daily: nextDaily };
  nextDifficulty = "standard";
  nextDaily = undefined;
  hintRevealed = false;
  reported = false;
  say();
  say(rule(s.title));
  say(c.dim(`${s.org}${s.sector ? ` · ${s.sector}` : ""} · ${LEVEL_LABELS[s.level]}`));
  say();
  say(md(`**${s.role}**`));
  say();
  say(md(s.briefing));
  say();
  say(c.bold("Objectives"));
  if (sim.mode.difficulty === "hard") say(`  Hidden in hard mode. You'll see all ${s.objectives.length} in the debrief.`);
  else for (const o of s.objectives) say(`  - ${o.text}`);
  say();
  if (modeLabel(sim.mode)) say(c.bold(`Mode: ${modeLabel(sim.mode)}. `) + c.dim(DIFFICULTY_INFO[sim.mode.difficulty].help));
  if (sim.mode.difficulty === "coached") say(c.dim("Type hint for a nudge, hint show for the next model step, and undo to go back a step."));
  const setup = tailorSummary(s);
  if (setup.length) {
    say(c.dim(`Setup: ${setup.map((t) => `${t.label}: ${t.value}`).join("; ")}. Type setup to see what you can change.`));
  }
  if (s.seed !== undefined) say(c.dim(`This scenario changes from run to run. This is run ${s.seed}; play it again with run=${s.seed}.`));
  say(c.dim(`The exercise starts at ${clockLabel(s, 0)} and runs for up to ${duration(s.limit)}.`));
  say(c.dim(`Useful commands: inbox, read, actions, do <n>, wait, status, log, help.`));
  say();
  showEvents(sim.log);
}

function showMessage(i: number): void {
  if (!sim) return;
  const d = sim.inbox[i];
  if (!d) {
    say(c.red("No message with that number."));
    return;
  }
  sim.markRead(i);
  say(rule(`${CHANNEL_LABELS[d.inject.via]} · ${clockLabel(sim.scenario, d.time)}`));
  say(`${c.bold("From:")} ${d.inject.from}`);
  say(`${c.bold("Subject:")} ${d.inject.subject}`);
  say();
  say(md(d.body));
  say();
}

function showEvents(events: LogEntry[]): void {
  if (!sim) return;
  for (const e of events) {
    if (e.kind === "inject") {
      const i = sim.inbox.findIndex((d) => d.inject.id === e.ref);
      if (i >= 0) showMessage(i);
    } else if (e.kind === "action") {
      say(rule(`${clockLabel(sim.scenario, e.time)} · Done: ${e.title}`));
      if (e.text) say(md(e.text));
      say();
    } else if (e.kind === "phase") {
      showPhase(e.ref!);
    } else if (e.kind === "rule") {
      say(c.yellow(`  ${clockLabel(sim.scenario, e.time)}  ${e.title}`));
    } else if (e.kind === "end") {
      showDebrief();
    }
  }
}

function showPhase(id: string): void {
  if (!sim) return;
  const ph = sim.scenario.phases.find((x) => x.id === id);
  if (!ph) return;
  say(rule(`Discussion: ${ph.title}`));
  if (ph.text) {
    say(md(ph.text));
    say();
  }
  ph.questions.forEach((q, i) => say(`  ${c.cyan(`${i + 1}.`)} ${q}`));
  say();
  say(c.dim("  Talk it through, then type note <text> to record your answer. It goes into your report."));
  say();
}

function showCoach(notes: CoachNote[]): void {
  for (const n of notes) {
    const tag = n.kind === "good" || n.kind === "on-track" ? c.green : n.kind === "off-path" ? c.yellow : c.red;
    say(`  ${tag(COACH_LABEL[n.kind] + ":")} ${n.text}`);
  }
}

function statusLine(): string {
  if (!sim || !sim.scenario.status.length || sim.mode.difficulty === "hard") return "";
  const tone = (t: string, x: string) => (t === "ok" ? c.green(x) : t === "bad" ? c.red(x) : t === "warn" ? c.yellow(x) : c.cyan(x));
  return sim
    .statusNow()
    .map((st) => `${c.dim(st.item.label + ":")} ${tone(st.tone, st.text)}`)
    .join(c.dim("  ·  "));
}

function showInbox(): void {
  if (!sim) return;
  if (!sim.inbox.length) {
    say("Your inbox is empty.");
    return;
  }
  sim.inbox.forEach((d, i) => {
    const mark = d.read ? "  " : c.cyan("● ");
    say(`${mark}${String(i + 1).padStart(2)}. ${c.dim(clockLabel(sim!.scenario, d.time))}  ${c.dim(CHANNEL_LABELS[d.inject.via].padEnd(11))} ${d.inject.from}: ${d.read ? d.inject.subject : c.bold(d.inject.subject)}`);
  });
}

function showActions(): void {
  if (!sim) return;
  const list = sim.availableActions();
  if (!list.length) {
    say(sim.ended ? "The exercise has ended. Type report, or next." : "Nothing to do right now. Try wait.");
    return;
  }
  if (sim.mode.difficulty === "hard") {
    const key = (id: string) => [...`${sim!.scenario.id}/${id}`].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0, 2166136261);
    list
      .map((a) => ({ a, n: list.indexOf(a) + 1 }))
      .sort((x, y) => key(x.a.id) - key(y.a.id))
      .forEach(({ a, n }) => say(`  ${String(n).padStart(2)}. ${a.label} ${c.dim(`(${duration(a.takes)})`)}`));
  } else {
    for (const g of GROUPS) {
      const items = list.map((a, i) => ({ a, i })).filter((x) => x.a.group === g);
      if (!items.length) continue;
      say(c.bold(GROUP_INFO[g].label));
      for (const { a, i } of items) say(`  ${String(i + 1).padStart(2)}. ${a.label} ${c.dim(`(${duration(a.takes)})`)}`);
    }
  }
  say();
  say(c.dim("Type do <number>. Each action takes the time shown, and the world keeps moving while you work."));
}

function showStatus(): void {
  if (!sim) {
    say("No exercise running. Type scenarios.");
    return;
  }
  const s = sim.scenario;
  say(`${header()}  ${c.dim(`ends at ${clockLabel(s, s.limit)} at the latest`)}`);
  if (sim.mode.difficulty === "hard") {
    say("  Hard mode: measures, plant status and objectives stay hidden until the debrief.");
    const unread = sim.unread();
    if (unread) say(c.cyan(`\n${unread} unread message${unread === 1 ? "" : "s"}. Type read.`));
    return;
  }
  for (const m of s.meters) {
    say(`  ${m.label.padEnd(22)} ${bar(sim.meters[m.id], m.good)} ${String(sim.meters[m.id]).padStart(3)}  ${c.dim(m.good === "high" ? "higher is better" : "lower is better")}`);
  }
  if (s.status.length) {
    say();
    say(`  ${statusLine()}`);
  }
  say();
  say(c.bold("Objectives"));
  for (const o of s.objectives) say(`  - ${o.text}`);
  const unread = sim.unread();
  if (unread) say(c.cyan(`\n${unread} unread message${unread === 1 ? "" : "s"}. Type read.`));
}

function showLog(): void {
  if (!sim) return;
  for (const e of sim.log) {
    const t = c.dim(clockLabel(sim.scenario, e.time).padEnd(10));
    const what = e.kind === "inject" ? `Received  ${e.title}` : e.kind === "action" ? c.green(`Action    ${e.title}`) : e.kind === "rule" ? c.yellow(`          ${e.title}`) : c.bold(e.title);
    say(`${t} ${what}`);
  }
}

function showDebrief(): void {
  if (!sim) return;
  const s = sim.scenario;
  const d = sim.debrief();
  if (sim.mode.difficulty !== "coached") saveProgress(s.id, d.score);
  const counted = sim.mode.daily ? saveDaily(sim.mode.daily, dailyResult(s.id, d)) : false;
  say();
  say(rule("Debrief"));
  if (modeLabel(sim.mode)) say(c.dim(`Mode: ${modeLabel(sim.mode)}`));
  say(md(d.endText));
  say();
  const g = grade(d, s);
  say(`  ${c.bold("Result:")} ${d.passed ? c.green(g) : c.red(g)}  ${c.bold(`${d.score}%`)} ${c.dim(`(pass mark ${s.passMark}%)`)}`);
  say(`  ${c.bold("Time used:")} ${duration(d.time)}, ending at ${clockLabel(s, d.time)}`);
  say();
  for (const o of d.objectives) {
    say(`  ${o.passed ? c.green("✔") : c.red("✘")} ${c.bold(o.objective.text)}`);
    say(md(o.passed ? o.objective.hit : o.objective.miss, "      "));
  }
  if (d.lessons.length) {
    say();
    say(c.bold("  Notes on your decisions"));
    for (const l of d.lessons) {
      say(`  ${c.yellow("•")} ${l.action.label}`);
      say(md(l.text, "      "));
    }
  }
  if (s.attack.length) {
    say();
    say(c.bold(`  Attack path (MITRE ATT&CK${s.attackMatrix === "ics" ? " for ICS" : ""})`));
    s.attack.forEach((a, i) => say(`  ${i + 1}. ${c.dim(a.tactic.padEnd(26))} ${a.technique} ${a.name}`));
  }
  if (sim.mode.daily) {
    const all = loadDaily();
    const r = all[sim.mode.daily];
    say();
    if (r) {
      const day = dailyChallenge(scenarios, sim.mode.daily);
      say(counted ? c.bold(`  Daily challenge: counted. ${dailyStreak(all, sim.mode.daily)} day(s) in a row.`) : c.dim(`  Daily challenge: today's result was already ${r.score}%. This run doesn't change it.`));
      say(`  ${dailyShareText({ day: sim.mode.daily, number: day.number, title: day.scenario.title }, r, "https://sdtslmn.github.io/ttxsim/")}`);
    }
  }
  if (sim.mode.difficulty === "coached") say(c.dim("\n  Coached runs don't count toward your best scores."));
  say();
  say(c.dim(`Type report to save an after-action report, map to see your path, play ${[scenarios.findIndex((x) => x.id === s.id) + 1, settingArgs(s)].filter(Boolean).join(" ")} to try again, or next.`));
}

function writeReport(file?: string): void {
  if (!sim) return;
  if (!sim.ended) {
    say("The report is ready once the exercise ends. Type end to finish now.");
    return;
  }
  const out = resolve(file ?? `ttxsim-report-${sim.scenario.id}.md`);
  writeFileSync(out, reportMarkdown(sim) + (lastFeedback ? feedbackMarkdown(lastFeedback) : ""));
  reported = true;
  say(`Saved ${out}`);
}

function parseWait(arg: string | undefined): number | undefined | null {
  if (!arg) return undefined;
  const m = /^(?:(\d+)h)?(?:(\d+)m?)?$/.exec(arg.trim());
  if (!m || (!m[1] && !m[2])) return null;
  return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
}

function showMap(s: Scenario): void {
  const flow = buildFlow(s);
  const overlay = sim && sim.scenario.id === s.id && sim.ended ? overlayPath(flow, sim) : undefined;
  say(rule(`Scenario map: ${s.title}`));
  if (s.seed !== undefined) say(c.dim(`Run ${s.seed}: ${variantSummary(s).map((v) => `${v.label.toLowerCase()} ${v.value}`).join("; ")}. Use run=${s.seed} with play or msel for the same run.`));
  say(c.dim(overlay ? "Your path is marked: ✔ you did it, ✘ you missed it, ! it happened to you." : "Spoilers: this is the model response, with traps and the consequences of skipping steps."));
  say();
  for (const step of flow.steps) {
    const kind = step.kind === "inject" ? "Message" : step.kind === "end" ? "End" : groupLabel(step.group);
    let mark = "  ";
    if (overlay && step.kind === "action") mark = overlay.done.has(step.id) ? c.green("✔ ") : c.red("✘ ");
    say(`${c.dim(clockLabel(s, step.time).padEnd(10))} ${mark}${c.dim(kind.padEnd(12))} ${step.kind === "action" ? c.bold(step.title) : step.title}`);
    for (const b of step.branches) {
      const hit = overlay?.happened.has(b.id) ? c.red("! ") : "  ";
      const label = b.kind === "trap" ? c.red("trap") : b.kind === "fail" ? c.red("fail") : c.yellow("if skipped");
      say(`${" ".repeat(13)}${hit}└─ ${label}: ${b.title}`);
    }
  }
  say();
  say(c.dim(`Type msel ${[scenarios.findIndex((x) => x.id === s.id) + 1 || s.id, settingArgs(s)].filter(Boolean).join(" ")} to save the master scenario events list for facilitators.`));
}

function writeMsel(s: Scenario, file?: string): void {
  const out = resolve(file ?? `ttxsim-msel-${s.id}${s.seed !== undefined ? `-run${s.seed}` : ""}.md`);
  const flow = buildFlow(s);
  writeFileSync(out, out.endsWith(".csv") ? mselCsv(flow) : mselMarkdown(flow));
  say(`Saved ${out}`);
  if (s.seed !== undefined) say(c.dim(`This MSEL is for run ${s.seed}. Start the exercise with run=${s.seed} so players get the same run.`));
}

function help(): void {
  say(`${c.bold("Before an exercise")}
  scenarios              list the scenarios
  play <n|id> [k=v ...]  start one, optionally with your own settings
  play <n> mode=coached  hints, feedback on each choice and undo (mode=hard hides the measures)
  daily                  today's daily challenge, the same for everyone
  hint, hint show        coached mode: a nudge, or the next model step
  undo                   coached mode: go back a step
  setup <n|id>           show the settings a scenario can take
  load <file.yaml>       start your own scenario file

${c.bold("During an exercise")}
  inbox                  list the messages you have received
  read [n]               read message n, or the next unread one
  actions                list what you can do right now
  do <n|id>              take an action (each one takes time)
  do <n> by=lead because <reason>   record who decided and why
  wait [30m|1h]          let time pass; on its own, waits for the next message
  status                 clock, measures and objectives
  brief                  show the briefing again
  log                    timeline so far
  discuss                show the current discussion questions again
  note <text>            record your answer to the current discussion point
  notes                  show your notes
  end                    finish now and see your debrief

${c.bold("After an exercise")}
  report [file]          save a Markdown after-action report
  feedback               optional AI feedback on your notes (needs ANTHROPIC_API_KEY)
  map                    show the scenario map with your path marked
  next                   start the next scenario

${c.bold("For facilitators")}
  team lead=Sara ops=Omar   seat a team (seats: ${DEFAULT_ROLES.map((r) => r.id).join(", ")})
  vote 2=5 4=1 [because ...]  record a show of hands and take the winning option
  push [n]               list optional injects, or push one now
  push "Subject" "Text"  send an inject you write on the spot
  map <n|id>             show a scenario's map (spoilers)
  msel <n|id> [file]     save the master scenario events list (.md, or .csv)

  help, quit`);
}

function pickScenario(ref: string): Scenario | undefined {
  if (/^\d+$/.test(ref)) return scenarios[Number(ref) - 1];
  return scenarios.find((s) => s.id === ref);
}

/** Split a typed line into words, keeping "quoted text" together. */
function words(line: string): string[] {
  return (line.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((w) => w.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));
}

/** Apply key=value settings to a scenario, or print what is wrong and return undefined. */
function tailored(s: Scenario, settings: string[]): Scenario | undefined {
  const modeWord = settings.find((w) => /^mode=/.test(w));
  if (modeWord) {
    const m = modeWord.slice(5).toLowerCase();
    if (m !== "standard" && m !== "coached" && m !== "hard") {
      say(c.red("mode takes standard, coached or hard."));
      return undefined;
    }
    nextDifficulty = m;
  }
  settings = settings.filter((w) => w !== modeWord);
  const seedWord = settings.find((w) => /^(seed|run)=/.test(w));
  const rest = settings.filter((w) => w !== seedWord);
  let seed: number | undefined;
  if (seedWord) {
    seed = Number(seedWord.split("=")[1]);
    if (!Number.isInteger(seed) || seed < 0) {
      say(c.red("The run number must be a whole number, for example run=4821."));
      return undefined;
    }
  }
  if (!rest.length && seed === undefined && !hasVariation(s)) return s;
  const { values, problems } = parseTailorArgs(s, rest);
  if (problems.length) {
    for (const p of problems) say(c.red(p));
    return undefined;
  }
  return applyTailoring(s, values, hasVariation(s) ? (seed ?? randomSeed()) : undefined);
}

/** The key=value words that reproduce a scenario's settings and run. */
function settingArgs(s: Scenario): string {
  return [
    ...tailorSummary(s)
      .filter((t) => t.changed)
      .map((t) => `${t.id}=${/\s/.test(t.value) ? `"${t.value}"` : t.value}`),
    ...(s.seed !== undefined ? [`run=${s.seed}`] : []),
  ].join(" ");
}

function showSetup(s: Scenario): void {
  const fields = tailorSummary(s);
  const n = scenarios.findIndex((x) => x.id === s.id) + 1;
  say(rule(`Setup: ${s.title}`));
  const groups = (s.template ?? s).variants;
  if (hasVariation(s)) {
    say(`This scenario changes from run to run${groups.length ? `: ${groups.map((g) => g.label.toLowerCase()).join(", ")}` : ""}, and some messages may or may not arrive.`);
    say(c.dim(`Each run has a number. Add run=<number> to replay one, for example play ${n || s.id} run=4821.`));
    say();
  }
  if (!fields.length) {
    say("This scenario has no settings to change.");
    return;
  }
  const defs = (s.template ?? s).tailor;
  for (const t of fields) {
    const f = defs.find((x) => x.id === t.id)!;
    say(`  ${c.cyan(t.id.padEnd(16))} ${t.label}: ${c.bold(t.value)}${f.type === "toggle" ? c.dim(" (yes or no)") : ""}`);
    if (f.help) say(`  ${" ".repeat(16)} ${c.dim(f.help)}`);
  }
  say();
  const sample = defs.map((f) => (f.type === "toggle" ? `${f.id}=${f.default ? "no" : "yes"}` : `${f.id}="Your ${f.label.toLowerCase()}"`))[0];
  say(`Type ${c.cyan(`play ${n || s.id} ${sample}`)} to start with your own settings.`);
}

function loadFile(file: string): Scenario | undefined {
  try {
    return loadScenario(readFileSync(file, "utf8"), file);
  } catch (err) {
    if (err instanceof ScenarioError) say(c.red(err.message));
    else say(c.red(`Could not read ${file}: ${(err as Error).message}`));
    return undefined;
  }
}

function run(line: string): boolean {
  const [cmd, ...rest] = line.trim().split(/\s+/);
  const typed = words(line.trim()).slice(1);
  const arg = rest.join(" ");
  switch ((cmd ?? "").toLowerCase()) {
    case "":
      return true;
    case "help":
    case "?":
      help();
      return true;
    case "quit":
    case "exit":
    case "q":
      return false;
    case "scenarios":
    case "list":
    case "ls":
      listScenarios();
      return true;
    case "play":
    case "start": {
      const [ref, ...settings] = typed;
      const base = ref ? pickScenario(ref) : scenarios[0];
      if (!base) say(c.red(`No scenario "${ref}". Type scenarios.`));
      else {
        const s = tailored(base, settings);
        if (s) start(s);
      }
      return true;
    }
    case "setup":
    case "tailor": {
      const s = typed[0] ? pickScenario(typed[0]) : sim?.scenario;
      if (!s) say(typed[0] ? c.red(`No scenario "${typed[0]}".`) : "Usage: setup <n|id>");
      else showSetup(s);
      return true;
    }
    case "load": {
      if (!arg) say("Usage: load <file.yaml>");
      else {
        const s = loadFile(arg);
        if (s) start(s);
      }
      return true;
    }
    case "map": {
      const [ref, ...settings] = typed;
      const base = ref ? pickScenario(ref) : sim?.scenario;
      if (!base) say(ref ? c.red(`No scenario "${ref}".`) : "Usage: map <n|id>");
      else {
        const s = tailored(base, settings);
        if (s) showMap(s);
      }
      return true;
    }
    case "msel": {
      const [ref, ...more] = typed;
      const file = more.find((w) => !w.includes("="));
      const base = ref ? pickScenario(ref) : sim?.scenario;
      if (!base) say("Usage: msel <n|id> [file.md|file.csv] [setting=value ...]");
      else {
        const s = tailored(base, more.filter((w) => w.includes("=")));
        if (s) writeMsel(s, file);
      }
      return true;
    }
    case "feedback": {
      if (!sim?.ended) {
        say("Feedback is for a finished exercise. Type end first.");
        return true;
      }
      const key = process.env.ANTHROPIC_API_KEY ?? "";
      if (!key) {
        say("Optional AI feedback on your notes and decisions uses your own Anthropic API key.");
        say(c.dim("Set ANTHROPIC_API_KEY and type feedback again. Your notes, decisions and the scenario summary are sent to the Anthropic API."));
        return true;
      }
      say(c.dim(`Asking ${process.env.TTXSIM_MODEL ?? AI_MODEL} for feedback on your notes and decisions...`));
      const done = sim;
      requestFeedback(done, { apiKey: key, model: process.env.TTXSIM_MODEL })
        .then((text) => {
          lastFeedback = text;
          say();
          say(md(text));
          say();
          say(c.dim("Type report to save it with the after-action report."));
        })
        .catch((err: Error) => say(c.red(err.message)))
        .finally(() => promptAgain?.());
      return true;
    }
    case "daily": {
      const d = dailyChallenge(scenarios);
      const all = loadDaily();
      say(c.bold(`Daily challenge #${d.number} (${d.day}): ${d.scenario.title}`));
      say(c.dim(`The same scenario and run for everyone today (UTC). Streak: ${dailyStreak(all, d.day)} day(s).`));
      if (all[d.day]) say(c.dim(`You already scored ${all[d.day].score}% today. This run won't count.`));
      nextDaily = d.day;
      start(applyTailoring(d.scenario, {}, hasVariation(d.scenario) ? d.seed : undefined));
      return true;
    }
    case "team": {
      if (typed.length) {
        const seats: Member[] = [];
        for (const w of typed) {
          const [role, ...name] = w.split("=");
          if (!DEFAULT_ROLES.some((r) => r.id === role)) {
            say(c.red(`No seat "${role}". Seats: ${DEFAULT_ROLES.map((r) => r.id).join(", ")}.`));
            return true;
          }
          seats.push({ role, name: name.join("=") });
        }
        pendingTeam = seats;
        if (sim && !sim.ended) sim.team = seats;
      }
      const seats = sim?.team.length ? sim.team : pendingTeam;
      if (!seats.length) {
        say("Solo play. To play as a team, name the seats, for example:");
        say(c.cyan("  team lead=Sara ops=Omar security=Lina comms"));
        say(c.dim(`Seats: ${DEFAULT_ROLES.map((r) => `${r.id} (${r.label})`).join(", ")}`));
      } else {
        say(c.bold("Team"));
        for (const m of seats) say(`  ${memberLabel(m)}`);
        say(c.dim(`In team play, add who decided and why: do 3 by=lead because <reason>. Put options to a vote with vote 2=5 4=1. The facilitator can push injects with push.`));
      }
      return true;
    }
    case "next": {
      const i = sim ? scenarios.findIndex((x) => x.id === sim!.scenario.id) : -1;
      const s = scenarios[i + 1];
      if (!s) say("That was the last scenario. Type scenarios to pick another.");
      else start(s);
      return true;
    }
  }
  if (!sim) {
    say(`Start an exercise first: type ${c.cyan("scenarios")}, then ${c.cyan("play 1")}.`);
    return true;
  }
  switch (cmd.toLowerCase()) {
    case "inbox":
    case "messages":
      showInbox();
      break;
    case "read": {
      if (arg) showMessage(Number(arg) - 1);
      else {
        const i = sim.inbox.findIndex((d) => !d.read);
        if (i < 0) say("No unread messages. Type inbox to see them all.");
        else showMessage(i);
      }
      break;
    }
    case "actions":
    case "a":
      showActions();
      break;
    case "do":
    case "act": {
      if (!arg) {
        say("Usage: do <number or id>. Type actions to see the list.");
        break;
      }
      const [ref, ...more] = typed;
      const { by, rationale } = decisionMeta(more);
      const before = objectiveState(sim);
      const r = by || rationale || sim.team.length ? sim.decide(ref, { by, rationale }) : sim.act(ref);
      if (!r.ok && !r.events.length) say(c.red(r.error ?? "That didn't work."));
      else showEvents(r.events);
      if (r.ok && r.action && sim.mode.difficulty === "coached") showCoach(coachAfter(sim, r.action, before));
      hintRevealed = false;
      if (!sim.ended && r.ok) {
        if (sim.scenario.status.length) say(`  ${statusLine()}`);
        say(c.dim(`${header()}  Type actions for what's next.`));
      }
      break;
    }
    case "vote": {
      // vote 3=4 5=2 because ...
      const counts: { ref: string; votes: number }[] = [];
      const rest2: string[] = [];
      for (const w of typed) {
        const m = /^(\w+)=(\d+)$/.exec(w);
        if (m && !rest2.length) counts.push({ ref: m[1], votes: Number(m[2]) });
        else rest2.push(w);
      }
      const options = counts.map((x) => ({ ...x, action: sim!.findAction(x.ref) }));
      const bad = options.find((o) => !o.action);
      if (counts.length < 2 || bad) {
        say(bad ? c.red(`Option "${bad.ref}" is not an action you can take now.`) : "Usage: vote <n>=<votes> <m>=<votes> [because <reason>]. Example: vote 2=5 4=1 because we need the path cut first");
        break;
      }
      const top = options.reduce((a, b) => (b.votes > a.votes ? b : a));
      const { rationale } = decisionMeta(rest2);
      const r = sim.decide(top.action!.id, { by: "Team vote", rationale, vote: options.map((o) => ({ action: o.action!.id, label: o.action!.label, votes: o.votes })) });
      say(c.dim(`The vote goes to: ${top.action!.label} (${top.votes} of ${options.reduce((n, o) => n + o.votes, 0)}).`));
      showEvents(r.events);
      if (!sim.ended && r.ok) say(c.dim(`${header()}  Type actions for what's next.`));
      break;
    }
    case "push": {
      const list = sim.pushable();
      if (!typed.length) {
        if (!list.length) say("No optional injects left to push.");
        list.forEach((inj, i) => {
          say(`  ${c.cyan(String(i + 1).padStart(2))}. ${inj.subject} ${c.dim(`(${inj.from}${inj.id.startsWith("fac_") ? ", any scenario" : ""})`)}`);
          if (inj.note) say(`      ${c.dim(inj.note)}`);
        });
        say(c.dim(`Type push <n> to send one, or push "Subject" "Message" from="Sender" to write your own.`));
        break;
      }
      const pick = /^\d+$/.test(typed[0]) ? list[Number(typed[0]) - 1] : list.find((x) => x.id === typed[0]);
      if (pick) {
        showEvents(sim.push(pick.id));
        break;
      }
      const from = typed.find((w) => w.startsWith("from="))?.slice(5) ?? "Facilitator";
      const text = typed.filter((w) => !w.startsWith("from="));
      showEvents(sim.pushCustom(from, text[0] ?? "", text.slice(1).join(" ")));
      break;
    }
    case "wait":
    case "w": {
      const m = parseWait(arg);
      if (m === null) {
        say("Usage: wait, wait 30m, wait 2h");
        break;
      }
      if (m === undefined && sim.mode.difficulty === "hard") {
        say("In hard mode you choose how long to wait: wait 15m, wait 1h.");
        break;
      }
      const before = sim.time;
      const objBefore = objectiveState(sim);
      const events = sim.wait(m);
      if (!events.length) say(c.dim(`${duration(sim.time - before)} pass quietly. ${header()}`));
      else showEvents(events);
      if (sim.mode.difficulty === "coached") showCoach(coachAfterTime(sim, objBefore));
      hintRevealed = false;
      break;
    }
    case "hint": {
      if (sim.mode.difficulty !== "coached") {
        say(`Hints are for coached mode. Start with ${c.cyan(`play ${scenarios.findIndex((x) => x.id === sim!.scenario.id) + 1} mode=coached`)}.`);
        break;
      }
      const h = nextHint(sim);
      say(`${c.cyan("Coach:")} ${h.nudge}`);
      if (h.kind === "act" && typed[0] === "show") {
        if (!hintRevealed) sim.mode.hints += 1;
        hintRevealed = true;
        const n = sim.availableActions().findIndex((a) => a.id === h.action!.id) + 1;
        say(`${c.cyan("Try:")} ${n}. ${h.action!.label}`);
      } else if (h.kind === "act") say(c.dim("Type hint show to see the action."));
      break;
    }
    case "undo": {
      if (sim.mode.difficulty !== "coached") {
        say("Going back a step is only in coached mode.");
        break;
      }
      const back = sim.undo();
      if (!back) {
        say("Nothing to take back yet.");
        break;
      }
      sim = back;
      hintRevealed = false;
      say(c.dim(`Back to ${header()}. Type actions or inbox.`));
      break;
    }
    case "status":
    case "s":
      showStatus();
      break;
    case "brief":
    case "briefing":
      say(md(sim.scenario.briefing));
      break;
    case "log":
    case "timeline":
      showLog();
      break;
    case "end":
    case "finish":
      if (sim.ended) showDebrief();
      else {
        sim.finish("You ended the exercise.");
        showEvents(sim.log.slice(-1));
      }
      break;
    case "report":
      writeReport(arg || undefined);
      break;
    case "note": {
      const current = sim.phases[sim.phases.length - 1];
      if (!current) say("There is no discussion point yet.");
      else if (!arg) say("Usage: note <your answer>");
      else {
        const prev = sim.notes[current.phase.id];
        sim.setNote(current.phase.id, prev ? `${prev}\n${arg}` : arg);
        say(c.dim(`Noted under "${current.phase.title}".`));
      }
      break;
    }
    case "notes":
      if (!sim.phases.length) say("No discussion points yet.");
      for (const p of sim.phases) {
        say(c.bold(p.phase.title));
        say(sim.notes[p.phase.id] ? md(sim.notes[p.phase.id]) : c.dim("  No notes yet."));
      }
      break;
    case "discuss":
      if (!sim.phases.length) say("No discussion points yet.");
      else showPhase(sim.phases[sim.phases.length - 1].phase.id);
      break;
    default:
      say(`Unknown command "${cmd}". Type help.`);
  }
  return true;
}

function interactive(first?: Scenario): void {
  say(c.bold(`TTXSim ${VERSION}`) + c.dim(" · incident response tabletop exercise simulator"));
  say(c.dim("All organizations, people and events in these scenarios are fictional."));
  if (first) start(first);
  else listScenarios();
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: c.cyan("ttx> ") });
  promptAgain = () => rl.prompt();
  rl.prompt();
  rl.on("line", (line) => {
    let keep = true;
    try {
      keep = run(line);
    } catch (err) {
      say(c.red(`Something went wrong: ${(err as Error).message}`));
    }
    if (!keep) {
      rl.close();
      return;
    }
    rl.prompt();
  });
  rl.on("close", () => {
    if (sim?.ended && !reported) say(c.dim("Tip: next time, type report before quitting to keep an after-action report."));
    say("Bye.");
    process.exit(0);
  });
}

function main(): void {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "validate") process.exit(validate(args));
  if (cmd === "--version" || cmd === "-v") {
    say(VERSION);
    return;
  }
  if (cmd === "--help" || cmd === "-h") {
    say("Usage: ttxsim                 interactive mode");
    say("       ttxsim play <n|id> [setting=value ...]  start a scenario");
    say("       ttxsim play <file>     start your own scenario file");
    say("       ttxsim list            list scenarios");
    say("       ttxsim validate [files] check scenario files");
    say("       ttxsim map <n|id>      show a scenario map");
    say("       ttxsim msel <n|id> [file] [setting=value ...] save the master scenario events list");
    say("       ttxsim setup <n|id>    show the settings a scenario can take");
    return;
  }
  try {
    scenarios = builtinScenarios();
  } catch (err) {
    say(c.red((err as Error).message));
    process.exit(1);
  }
  if (cmd === "list") {
    listScenarios();
    return;
  }
  const lookup = (ref: string) => pickScenario(ref) ?? (ref && existsSync(ref) && /\.ya?ml$/.test(ref) ? loadFile(ref) : undefined);
  if (cmd === "map" || cmd === "msel" || cmd === "setup") {
    const base = lookup(args[0] ?? "");
    if (!base) {
      say(c.red(`No scenario "${args[0] ?? ""}".`));
      process.exit(1);
    }
    if (cmd === "setup") {
      showSetup(base);
      return;
    }
    const more = args.slice(1);
    const s = tailored(base, more.filter((w) => w.includes("=")));
    if (!s) process.exit(1);
    if (cmd === "map") showMap(s);
    else writeMsel(s, more.find((w) => !w.includes("=")));
    return;
  }
  if (cmd === "play") {
    const ref = args[0] ?? "1";
    const base = lookup(ref);
    if (!base) {
      say(c.red(`No scenario "${ref}".`));
      process.exit(1);
    }
    const s = tailored(base, args.slice(1));
    if (!s) process.exit(1);
    interactive(s);
    return;
  }
  interactive();
}

main();
