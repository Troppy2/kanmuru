/** Plan mode: the lead asks until it can write a spec, then you decide what happens to it. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FOLDER } from "./project.ts";
import { LEAD_SHELL } from "./prompts.ts";
import { parseReads, READ_HELP } from "./refs.ts";
import { within } from "./skills.ts";
import type { AgentResult } from "./types.ts";

export interface Question {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
  /** A permission question: the command it would run. */
  command?: string;
  /** A permission question: the file outside your folder it would touch. */
  path?: string;
}

const ROUNDS = 5;

export function interviewPrompt(goal: string, notes = "", shell = false): string {
  return `You are the lead. Before any building, write a spec (a short PRD) for this with the user.

Goal:
${goal}

Read only what you need from the project. Never ask what the project already answers.
${shell ? LEAD_SHELL : READ_HELP}
If the message is only a question and needs no spec, reply with ANSWER: and your reply.

To ask the user, reply with QUESTIONS: followed by JSON only, 1 to 4 questions:
QUESTIONS:
[{"header":"short tag","question":"the question?","options":[{"label":"Recommended choice","description":"what it means"},{"label":"Other choice","description":"trade-off"}],"multiSelect":false}]
Put your recommendation first. Give 2 to 4 options. The user can always type their own.
Cover what matters and is still open: who it is for, the happy path, what is out of scope, data, errors, how to know it works.

When you know enough, reply with SPEC: followed by the spec in markdown:
a title line, Goal, Out of scope, How it works, Files to touch, Acceptance checks, Open questions.
Keep it under 150 lines.${notes}`;
}

export function parseInterview(text: string): { questions: Question[] } | { spec: string } | { answer: string } {
  const spec = /(?:^|\n)[ \t*#]*SPEC:\**[ \t]*\n?([\s\S]+)/.exec(text);
  const asked = /(?:^|\n)[ \t*#]*QUESTIONS:\**\s*([\s\S]+)/.exec(text);
  if (asked && (!spec || asked.index < spec.index)) {
    const body = asked[1];
    const list = JSON.parse(body.slice(body.indexOf("["), body.lastIndexOf("]") + 1)) as unknown[];
    const questions = list.slice(0, 4).flatMap((item): Question[] => {
      const q = item as Partial<Question>;
      const options = (Array.isArray(q.options) ? q.options : [])
        .map((o) => (typeof o === "string" ? { label: o } : o))
        .filter((o) => typeof o?.label === "string" && o.label.trim())
        .slice(0, 4);
      if (typeof q.question !== "string") return [];
      return [{ question: q.question, header: typeof q.header === "string" ? q.header : undefined, options, multiSelect: q.multiSelect === true }];
    });
    if (questions.length) return { questions };
  }
  if (spec) return { spec: spec[1].trim() };
  const answer = /(?:^|\n)[ \t*#]*ANSWER:\**[ \t]*([\s\S]+)/.exec(text);
  if (answer) return { answer: answer[1].trim() };
  // A reply that skipped the label but reads like a spec still counts.
  if (/^\s*#/.test(text)) return { spec: text.trim() };
  throw new Error(`The lead gave neither questions nor a spec: ${text.slice(0, 300)}`);
}

export interface Interview {
  goal: string;
  notes?: string;
  /** One turn with the lead. The session carries the earlier turns. */
  ask: (prompt: string, sessionId?: string) => Promise<AgentResult>;
  /** Shows a question. Undefined means the user backed out. */
  question: (question: Question) => Promise<string | undefined>;
  /** Earlier turns, when the spec is being changed. */
  sessionId?: string;
  change?: string;
  /** The lead has a shell. */
  shell?: boolean;
  /** Answers its READ: lines, asking you. */
  grant?: (paths: string[]) => Promise<string>;
}

/** Returns the spec or a plain answer, or undefined when you backed out. */
export async function interview(i: Interview): Promise<{ spec?: string; answer?: string; sessionId?: string } | undefined> {
  let sessionId = i.sessionId;
  const opening = interviewPrompt(i.goal, i.notes, i.shell);
  let prompt = i.change ? `The user wants the spec changed: ${i.change}\nReply with QUESTIONS: or the whole new SPEC:.` : opening;
  // Without a session to resume, each turn has to carry what was said before.
  const said: string[] = [];
  let reads = 0;
  for (let round = 0; round <= ROUNDS; round++) {
    const alone = sessionId || (!said.length && !i.change);
    const result = await i.ask(alone ? prompt : `${opening}\n\nSo far:\n${said.join("\n")}\n\n${prompt}`, sessionId);
    if (!result.ok) throw new Error(`The lead could not answer: ${result.error}`);
    sessionId = result.sessionId;
    const wanted = /(?:^|\n)[ \t*#]*(SPEC|QUESTIONS):/.test(result.text) ? [] : parseReads(result.text);
    if (wanted.length && i.grant && reads < 6) {
      reads++;
      prompt = await i.grant(wanted);
      said.push(prompt);
      // Reading is not a round of questions.
      round--;
      continue;
    }
    let reply;
    try {
      reply = parseInterview(result.text);
    } catch (error) {
      if (round === ROUNDS) throw error;
      prompt = "That could not be read. Reply with QUESTIONS: and JSON, or SPEC: and markdown.";
      continue;
    }
    if (!("questions" in reply)) return { ...reply, sessionId };
    const answers: string[] = [];
    for (const q of reply.questions) {
      const answer = await i.question(q);
      if (answer === undefined) return undefined;
      answers.push(`- ${q.question} ${answer}`);
    }
    said.push(...answers);
    const last = round >= ROUNDS - 1;
    prompt = `The user's answers:\n${answers.join("\n")}\n${last ? "Write the SPEC: now." : "Ask more only if something important is still open. Otherwise reply with SPEC:."}`;
  }
  throw new Error("The lead kept asking without writing a spec.");
}

export function slug(text: string): string {
  const words = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return words.slice(0, 48).replace(/-+$/, "") || "spec";
}

/** Saves to .kanmuru/specs without ever replacing an earlier spec. */
export function saveSpec(repo: string, goal: string, spec: string, now = new Date()): string {
  const dir = join(repo, FOLDER, "specs");
  mkdirSync(dir, { recursive: true });
  // A .kanmuru that is a link to elsewhere gets nothing written through it.
  if (!within(repo, dir)) throw new Error("The .kanmuru folder leads outside this project.");
  const stem = `${now.toISOString().slice(0, 10)}-${slug(/^#\s*(.+)$/m.exec(spec)?.[1] ?? goal)}`;
  let name = `${stem}.md`;
  for (let n = 2; existsSync(join(dir, name)); n++) name = `${stem}-${n}.md`;
  writeFileSync(join(dir, name), `${spec.trim()}\n`, { flag: "wx" });
  return `${FOLDER}/specs/${name}`;
}
