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

/** plan and review only read. work may edit files in its own worktree. */
export type Role = "plan" | "work" | "review" | "advise";

export interface AgentRequest {
  role: Role;
  prompt: string;
  cwd: string;
  model: string;
  sessionId?: string;
  /** How hard to think. Unset leaves the model on its own default. */
  effort?: string;
  timeoutMs: number;
}

export interface AgentResult {
  ok: boolean;
  text: string;
  sessionId?: string;
  usage: Usage;
  error?: string;
  /** Something worth telling the user, such as a setting the model could not use. */
  note?: string;
}

/** One adapter per harness. Adding a harness means writing one of these. */
export interface Adapter {
  run(request: AgentRequest): Promise<AgentResult>;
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
  attempts: number;
  escalated: boolean;
  /** Messages and questions this task has sent. */
  sent: number;
  inbox: Message[];
  note?: string;
  /** Why it is waiting for the user. */
  question?: string;
  allowProtected?: boolean;
  /** The user said "allow" to a shell command this task requested. */
  allowShell?: boolean;
  /** Shell commands the user allowed, waiting to be run. */
  shellPending?: string[];
  /** Commit the task's worktree started from. */
  startRef?: string;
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
