/** One character for each thing that can happen, so a glance says which it was. */
import type { Tone } from "./style.ts";

export const ICONS = {
  plan: ["◆", "blue"],
  look: ["◇", "blue"],
  start: ["»", "amber"],
  done: ["✓", "green"],
  fail: ["✗", "red"],
  ask: ["?", "amber"],
  hand: ["¿", "violet"],
  chat: ["↳", "violet"],
  bounce: ["↻", "amber"],
  up: ["↑", "violet"],
  stop: ["■", "red"],
  warn: ["!", "amber"],
} as const satisfies Record<string, readonly [string, Tone]>;

export type IconName = keyof typeof ICONS;
