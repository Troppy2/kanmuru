import { addUsage, noUsage, totalTokens, type Call, type RunState, type Usage } from "./types.ts";

const count = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const sum = (calls: Call[]): Usage => calls.reduce((total, c) => addUsage(total, c.usage), noUsage());

function table(rows: string[][]): string {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}

/** Tokens per model, with how many of the tasks it last held got done. */
export function scoreboard(state: RunState): string {
  const rows = [["model", "calls", "new in", "cached", "out", "cost", "tasks done"]];
  const row = (name: string, calls: Call[], score: string) => {
    const u = sum(calls);
    rows.push([name, String(calls.length), count(u.input + u.cacheWrite), count(u.cacheRead), count(u.output), `$${u.costUsd.toFixed(3)}`, score]);
  };
  for (const model of [...new Set(state.calls.map((c) => c.model))]) {
    const held = state.tasks.filter((t) => t.model === model);
    row(
      model,
      state.calls.filter((c) => c.model === model),
      held.length ? `${held.filter((t) => t.status === "done").length}/${held.length}` : "",
    );
  }
  row("total", state.calls, "");
  return `${table(rows)}\n\nTotal tokens: ${count(totalTokens(sum(state.calls)))}. Cost is list price, not necessarily what you pay.`;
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
  if (by("done").length) {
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
