export interface Usage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  costUsd: number;
}

export const noUsage = (): Usage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0 });

export const addUsage = (a: Usage, b: Usage): Usage => ({
  input: a.input + b.input,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  output: a.output + b.output,
  costUsd: a.costUsd + b.costUsd,
});

export const totalTokens = (u: Usage): number => u.input + u.cacheRead + u.cacheWrite + u.output;

/** Error an adapter returns when an agent worked outside its folder. */
export const WRONG_FOLDER = "An agent worked in the wrong folder:";

/** Only work may edit files, in its own worktree. side is a sub-agent you sent. */
export type Role = "plan" | "work" | "review" | "advise" | "side";

/** What a model is doing while you wait for it. */
export type AgentEvent = { kind: "say" | "think" | "tool"; text: string } | { kind: "usage"; usage: Usage } | ToolCall;

/** One real tool call, as it starts and as it ends. */
export interface ToolCall {
  kind: "call";
  id: string;
  name: string;
  input: Record<string, unknown>;
  status: "running" | "ok" | "error";
  output?: string;
}

/** Asked before a tool runs. Resolves to whether it may, and why not. */
export type Permit = (tool: string, input: Record<string, unknown>, how?: { canRewrite: boolean }) => Promise<{ allow: boolean; reason?: string; input?: Record<string, unknown> }>;

export interface AgentRequest {
  role: Role;
  prompt: string;
  cwd: string;
  model: string;
  sessionId?: string;
  /** How hard to think. Unset leaves the model on its own default. */
  effort?: string;
  timeoutMs: number;
  /** Set only when cwd is a copy Kanmuru made. Commands run only if you also allow them. */
  shell?: boolean;
  /** Pictures the user attached, as full paths. */
  images?: string[];
  /** False keeps the MCP servers out. Only the lead and workers ever get them. */
  mcp?: boolean;
  /** Silence this long means it hung. */
  idleMs?: number;
  signal?: AbortSignal;
  /** Set for agent mode: the model uses real tools in cwd, and each one that needs it is asked here. */
  permit?: Permit;
  onEvent?: (event: AgentEvent) => void;
}

export interface AgentResult {
  ok: boolean;
  text: string;
  sessionId?: string;
  usage: Usage;
  error?: string;
  /** Something worth telling the user, such as a setting the model could not use. */
  note?: string;
  /** It went quiet, ran out of time or was skipped: another model may do better. */
  hung?: boolean;
  /** The model that answered, when another one stepped in. */
  ran?: string;
}

/** One adapter per harness. Adding a harness means writing one of these. */
export interface Adapter {
  run(request: AgentRequest): Promise<AgentResult>;
  /** It can use real tools in your folder and send each permission ask to `permit`. */
  agent?: boolean;
}

export type TaskStatus = "queued" | "working" | "done" | "waiting" | "failed";

export interface Message {
  from: string;
  text: string;
}

export interface Task {
  id: number;
  title: string;
  instructions: string;
  dependsOn: number[];
  /** Skills the lead told the worker to read. */
  skills: string[];
  status: TaskStatus;
  /** "adapter:model" */
  model: string;
  sessionId?: string;
  /** Start the next turn in a fresh session, to save tokens. */
  compact?: boolean;
  attempts: number;
  escalated: boolean;
  /** Messages and questions this task has sent. */
  sent: number;
  inbox: Message[];
  note?: string;
  /** Why it is waiting for the user. */
  question?: string;
  /** Protected files waiting for your "allow": path to a hash of what you saw. */
  held?: Record<string, string>;
  /** Protected files you allowed, as they were then. A later change asks again. */
  approved?: Record<string, string>;
  /** Shell commands waiting for your answer. */
  shellPending?: string[];
  /** Your answer to them. It covers those commands only. */
  shellOk?: boolean;
  shellRounds?: number;
  /** Commit the task's worktree started from. */
  startRef?: string;
  /** Two workers have already had their go at it. */
  raced?: boolean;
}

export interface Call {
  task?: number;
  role: Role;
  model: string;
  usage: Usage;
  ok: boolean;
  seconds: number;
}

export interface RunState {
  id: string;
  goal: string;
  repo: string;
  /** Empty when the project is not a git repo. */
  base: string;
  /** Empty when the project is not a git repo. */
  branch: string;
  /** False when the project has no git repository. */
  isGit: boolean;
  /** Where git runs for this run, when your folder is not a git project. */
  gitRepo?: string;
  /** In that case, the last commit copied back to your folder. */
  delivered?: string;
  /** Set for loop mode: keep going until the lead says the goal is met. */
  loop?: { round: number; max: number; done?: string };
  /** Folders outside the project you let the team read. */
  refs?: string[];
  /** What was said earlier in the session, so "that" and "it" mean something. */
  context?: string;
  /** Debug: a test has to prove the bug. Race: two workers per task. */
  kind?: "debug" | "race";
  /** The goal pulled in text other people wrote, so commands need your OK. */
  guarded?: boolean;
  status: "planning" | "running" | "finished" | "stopped";
  /** The lead's reply when the goal needed no tasks. */
  answer?: string;
  stopReason?: string;
  tasks: Task[];
  calls: Call[];
  log: string[];
  /** Test and setup commands this run was started with. */
  commands?: { test?: string; setup?: string };
}
