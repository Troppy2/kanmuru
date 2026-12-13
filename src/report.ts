import { ledgerPath, samePath } from "./store.ts";
import { addUsage, noUsage, totalTokens, type Call, type RunState, type Usage } from "./types.ts";

const count = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const sum = (calls: Call[]): Usage => calls.reduce((total, c) => addUsage(total, c.usage), noUsage());

function table(rows: string[][]): string {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}

/** Claude Sonnet 5.5 list price per million tokens: the yardstick for "saved". */
const SONNET = { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 };
const dollars = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(3)}`;

/**
 * Work that other models finished, so Claude did not have to. Attempts that led
 * nowhere saved nothing. Planning and review are subtracted, so the number is
 * honest: net savings after the lead's planning and the reviews are paid for.
 */
export function saved(state: RunState): { calls: Call[]; usd: number } {
  const workCalls = state.calls.filter(
    (c) => c.role === "work" && !c.model.startsWith("claude:") && state.tasks.some((t) => t.id === c.task && t.status === "done" && t.model === c.model),
  );
  const u = sum(workCalls);
  const asSonnet = (u.input * SONNET.input + u.cacheWrite * SONNET.cacheWrite + u.cacheRead * SONNET.cacheRead + u.output * SONNET.output) / 1e6;

  // What Claude itself cost: lead planning + reviews (not the workers).
  const claudeCalls = state.calls.filter((c) => c.role === "plan" || c.role === "review");
  const claudeCost = sum(claudeCalls).costUsd;

  return { calls: workCalls, usd: asSonnet - u.costUsd - claudeCost };
}

const savedAcross = (states: RunState[]) => {
  const each = states.map(saved);
  return { calls: each.flatMap((s) => s.calls), usd: each.reduce((total, s) => total + s.usd, 0) };
};

/** Tokens per model, with how many of the tasks it last held got done. */
export function scoreboard(...states: RunState[]): string {
  const rows = [["model", "calls", "new in", "cached", "out", "cost", "tasks done"]];
  const calls = states.flatMap((s) => s.calls);
  const tasks = states.flatMap((s) => s.tasks);
  const row = (name: string, list: Call[], cost: number, score: string) => {
    const u = sum(list);
    rows.push([name, String(list.length), count(u.input + u.cacheWrite), count(u.cacheRead), count(u.output), dollars(cost), score]);
  };
  for (const model of [...new Set(calls.map((c) => c.model))]) {
    const held = tasks.filter((t) => t.model === model);
    const mine = calls.filter((c) => c.model === model);
    row(model, mine, sum(mine).costUsd, held.length ? `${held.filter((t) => t.status === "done").length}/${held.length}` : "");
  }
  row("total", calls, sum(calls).costUsd, "");
  const kept = savedAcross(states);
  row("saved (est.)", kept.calls, kept.usd, "");
  const note = "saved = finished work done outside Claude, at Sonnet list price";
  return `${table(rows)}\n${note}\n\nTotal tokens: ${count(totalTokens(sum(calls)))}. Cost is list price, not necessarily what you pay.`;
}

/** Every run so far, by period, then by model. */
export function usageReport(states: RunState[], repo: string, now = new Date()): string {
  if (!states.length) return "Nothing has been run yet.";
  // Run ids start with the time they began.
  const since = (days: number) => {
    const start = new Date(now.getTime() - days * 86_400_000).toISOString().replace(/[-:]/g, "").slice(0, 15);
    return states.filter((s) => s.id >= start);
  };
  const rows = [["", "runs", "tokens", "cost", "saved tokens", "saved cost"]];
  const periods: [string, RunState[]][] = [
    ["last 24 hours", since(1)],
    ["last 7 days", since(7)],
    ["this project", states.filter((s) => samePath(s.repo, repo))],
    ["all time", states],
  ];
  for (const [name, list] of periods) {
    const used = sum(list.flatMap((s) => s.calls));
    const kept = savedAcross(list);
    rows.push([name, String(list.length), count(totalTokens(used)), dollars(used.costUsd), count(totalTokens(sum(kept.calls))), dollars(kept.usd)]);
  }
  return `${table(rows)}\n\nBy model, all time:\n${scoreboard(...states)}\n\nEach new call is also logged in ${ledgerPath()}`;
}

export function status(state: RunState): string {
  const lines = [`Run ${state.id}: ${state.status}${state.stopReason ? ` (${state.stopReason})` : ""}`, `Goal: ${state.goal}`, ""];
  for (const t of state.tasks) lines.push(`${t.id}. [${t.status}] ${t.title}  (${t.model})`);
  if (state.log.length) lines.push("", ...state.log.slice(-6));
  return `${lines.join("\n")}\n\nTokens so far: ${count(totalTokens(sum(state.calls)))}`;
}

export function report(state: RunState): string {
  if (state.answer) return `${state.answer}\n\n${scoreboard(state)}`;
  const lines = [`Run ${state.id}: ${state.status}${state.stopReason ? ` (${state.stopReason})` : ""}`, `Goal: ${state.goal}`];
  const section = (title: string, list: RunState["tasks"], detail: (t: RunState["tasks"][number]) => string | undefined) => {
    if (!list.length) return;
    lines.push("", title);
    for (const t of list) {
      lines.push(`  ${t.id}. ${t.title}`);
      const extra = detail(t);
      if (extra) lines.push(`     ${extra.split("\n").join("\n     ")}`);
    }
  };
  const by = (s: string) => state.tasks.filter((t) => t.status === s);
  section("Done", by("done"), (t) => t.note);
  section("Waiting for you", by("waiting"), (t) => t.question);
  section("Failed", by("failed"), (t) => t.question?.slice(0, 600));
  section("Not started", by("queued"), (t) => (t.dependsOn.length ? `after task ${t.dependsOn.join(", ")}` : undefined));

  if (by("waiting").length || by("failed").length) {
    lines.push("", `Reply with: kanmuru answer <task> "your answer", then: kanmuru resume`);
  }
  if (by("done").length && state.isGit === false) {
    lines.push("", "The changes were copied into your folder.");
  } else if (by("done").length) {
    lines.push(
      "",
      `The work is on branch ${state.branch}. Nothing was pushed.`,
      `  See it:  git diff ${state.base.slice(0, 8)}..${state.branch}`,
      `  Take it: git merge --ff-only ${state.branch}`,
    );
  }
  lines.push("", scoreboard(state));
  return lines.join("\n");
}
