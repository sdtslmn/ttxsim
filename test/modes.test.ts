import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addDays,
  applyTailoring,
  builtinScenarios,
  coachAfter,
  DAILY_START,
  dailyChallenge,
  dailyNumber,
  dailyResult,
  dailyShareText,
  dailyStreak,
  modeLabel,
  nextHint,
  objectiveState,
  reportMarkdown,
  runSteps,
  Sim,
  utcDay,
} from "../src/core/index.js";

const byId = (id: string) => builtinScenarios().find((s) => s.id === id)!;
const snapshot = (sim: Sim) => ({
  time: sim.time,
  meters: { ...sim.meters },
  flags: [...sim.flags].sort(),
  done: [...sim.done.entries()].sort(),
  inbox: sim.inbox.map((d) => d.inject.id),
  ended: sim.ended,
  score: sim.debrief().score,
});

describe("journal, replay and undo", () => {
  it("replaying the journal gives the same run", () => {
    for (const s of builtinScenarios()) {
      const sim = runSteps(s, s.solution);
      const again = Sim.replay(s, sim.journal);
      assert.deepEqual(snapshot(again), snapshot(sim), s.id);
    }
  });

  it("records team decisions and facilitator injects too", () => {
    const sim = new Sim(byId("historian-pivot"));
    sim.team = [{ role: "lead", name: "Sara" }];
    sim.decide("cut_replication", { by: "Sara (Incident lead)", rationale: "Open path" });
    sim.push("fac_media");
    sim.pushCustom("Facilities", "Fire alarm test", "At 11:30.");
    sim.wait(30);
    const again = Sim.replay(sim.scenario, sim.journal, { team: sim.team });
    assert.deepEqual(again.decisions, sim.decisions);
    assert.deepEqual(again.pushed, sim.pushed);
    assert.deepEqual(snapshot(again), snapshot(sim));
  });

  it("does not write failed commands", () => {
    const sim = new Sim(byId("historian-pivot"));
    sim.act("no_such_action");
    sim.push("no_such_inject");
    assert.equal(sim.journal.length, 0);
  });

  it("undo takes back the last step and keeps notes", () => {
    const sim = new Sim(byId("ot-ransomware"));
    sim.act(sim.availableActions()[0].id);
    const before = snapshot(sim);
    const trap = sim.scenario.actions.find((a) => a.lesson && sim.availableActions().includes(a))!;
    sim.act(trap.id);
    sim.setNote("earlier_signs", "Nobody owned the jump host.");
    const back = sim.undo()!;
    assert.deepEqual(snapshot(back), before);
    assert.equal(back.notes.earlier_signs, "Nobody owned the jump host.");
    assert.equal(back.mode.undos, 1);
    assert.equal(new Sim(sim.scenario).undo(), undefined);
  });
});

describe("real time", () => {
  it("an action started in real time ends the same as one taken turn by turn", () => {
    const s = byId("historian-pivot");
    const turn = new Sim(s);
    turn.act("cut_replication");
    turn.act("scope_activity");
    const live = new Sim(s);
    assert.ok(live.begin("cut_replication").ok);
    assert.ok(live.busy);
    assert.ok(!live.availableActions().some((a) => a.id === "cut_replication"), "busy action is not offered again");
    assert.match(live.begin("isolate_ews").error!, /still working on/);
    assert.match(live.act("isolate_ews").error!, /still working on/);
    live.tick(5);
    assert.equal(live.busy, undefined);
    live.begin("scope_activity");
    for (let i = 0; i < 30; i++) live.tick(1);
    assert.deepEqual(snapshot(live), snapshot(turn));
    assert.deepEqual(
      live.journal.map((c) => c.kind),
      ["begin", "tick", "begin", "tick"],
      "consecutive ticks are merged",
    );
  });

  it("messages arrive while the team is still working", () => {
    const live = new Sim(byId("historian-pivot"));
    live.begin("scope_activity");
    const events = live.tick(15);
    assert.ok(events.some((e) => e.kind === "inject"), "the SOC note arrives during the 30 minute trace");
    assert.ok(live.busy, "still tracing");
  });

  it("waiting skips ahead and finishes the current action on the way", () => {
    const live = new Sim(byId("historian-pivot"));
    live.begin("image_ews"); // not available yet
    assert.equal(live.busy, undefined);
    live.begin("isolate_ews");
    live.wait(10);
    assert.ok(live.done.has("isolate_ews"));
  });
});

describe("coaching", () => {
  it("hints follow the model response and know when to wait", () => {
    const s = byId("ot-ransomware");
    const sim = new Sim(s);
    const first = nextHint(sim);
    assert.equal(first.kind, "act");
    assert.ok(s.solution.map((x) => x.replace(/^\?/, "")).includes(first.action!.id));
    assert.match(first.nudge, /^Think about the .+ actions next\.$/);
    const steps = s.solution.filter((x) => x !== "end");
    const last = steps[steps.length - 1];
    const almost = runSteps(s, steps.slice(0, -1));
    assert.equal(nextHint(almost).action?.id, last.replace(/^\?/, ""), "the last model step is suggested");
    const all = runSteps(s, steps.filter((x) => x !== "close"));
    all.finish();
    assert.equal(nextHint(all).kind, "done");
  });

  it("flags traps, model steps and objective changes", () => {
    const s = byId("historian-pivot");
    const sim = new Sim(s);
    const before = objectiveState(sim);
    const r = sim.act("cut_replication");
    const notes = coachAfter(sim, r.action!, before);
    assert.equal(notes[0].kind, "good");
    assert.ok(notes.some((n) => n.kind === "on-track" && /15 minutes/.test(n.text)));
    sim.act("isolate_ews");
    sim.act("disable_hist_sync");
    sim.act("scope_activity");
    sim.act("reset_ot_creds");
    sim.act("separate_accounts");
    const b2 = objectiveState(sim);
    const trap = sim.act("reconnect_now");
    assert.equal(coachAfter(sim, trap.action!, b2)[0].kind, "trap");

    const pump = new Sim(byId("pump-station-intrusion"));
    pump.act("keep_staff_away");
    const b3 = objectiveState(pump);
    const sent = pump.act("send_technician");
    const n3 = coachAfter(pump, sent.action!, b3);
    assert.equal(n3[0].kind, "trap");
    assert.ok(n3.some((n) => n.kind === "at-risk" && /Keep people safe/.test(n.text)));
  });
});

describe("daily challenge", () => {
  const list = builtinScenarios();

  it("numbers days from the launch and gives everyone the same run", () => {
    assert.equal(dailyNumber(DAILY_START), 1);
    assert.equal(dailyNumber(addDays(DAILY_START, 9)), 10);
    assert.deepEqual(dailyChallenge(list, "2027-01-05"), dailyChallenge(list, "2027-01-05"));
    assert.match(utcDay(new Date(Date.UTC(2026, 11, 31, 23, 30))), /^2026-12-31$/);
  });

  it("visits every scenario once per cycle", () => {
    const ids = Array.from({ length: list.length }, (_, i) => dailyChallenge(list, addDays(DAILY_START, i)).scenario.id);
    assert.equal(new Set(ids).size, list.length);
    const seeds = new Set(Array.from({ length: 20 }, (_, i) => dailyChallenge(list, addDays(DAILY_START, i)).seed));
    assert.ok(seeds.size > 15);
  });

  it("counts a streak back from today, or from yesterday before today is played", () => {
    const r = (score: number) => ({ id: "x", score, passed: score >= 70, hit: 1, of: 1 });
    const results = { "2027-01-03": r(80), "2027-01-04": r(60), "2027-01-05": r(90) };
    assert.equal(dailyStreak(results, "2027-01-05"), 3);
    assert.equal(dailyStreak(results, "2027-01-06"), 3);
    assert.equal(dailyStreak(results, "2027-01-07"), 0);
    assert.equal(dailyStreak({}, "2027-01-07"), 0);
  });

  it("writes a share line and marks the run in the report", () => {
    const d = dailyChallenge(list, "2027-01-05");
    const s = applyTailoring(d.scenario, {}, d.scenario.variants.length ? d.seed : undefined);
    const sim = runSteps(s, s.solution);
    sim.mode = { ...sim.mode, daily: d.day };
    const result = dailyResult(s.id, sim.debrief());
    const line = dailyShareText({ day: d.day, number: d.number, title: s.title }, result, "https://sdtslmn.github.io/ttxsim/");
    assert.match(line, /^TTXSim daily #26 \(2027-01-05\): .+\. 100%, (\d+) of \1 objectives\. https:/);
    assert.doesNotMatch(line, /[\u2013\u2014]/);
    assert.match(reportMarkdown(sim), /\*\*Mode:\*\* Daily challenge, 2027-01-05/);
  });

  it("labels modes in plain words", () => {
    const base = new Sim(byId("phishing-click")).mode;
    assert.equal(modeLabel(base), "");
    assert.equal(modeLabel({ ...base, difficulty: "coached", hints: 2, undos: 1 }), "Coached (2 hints, 1 step taken back)");
    assert.equal(modeLabel({ ...base, difficulty: "hard", realtime: true, speed: 20 }), "Hard; real time, an exercise hour in 3 minutes");
  });
});
