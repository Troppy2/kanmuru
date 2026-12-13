/** Kanmuru's goofy verbs. One per job, swapped every few seconds. */
import type { Role } from "../types.ts";

const VERBS: Record<Role, string[]> = {
  plan: ["Noodling", "Scheming", "Galaxy-braining", "Snooping around", "Doodling a master plan"],
  work: ["Yoinking", "Tinkering", "Bonking keys", "Wrangling code", "Cooking", "Zooming", "Scribbling"],
  review: ["Squinting", "Nitpicking", "Side-eyeing", "Sniffing for bugs", "Judging politely"],
  advise: ["Pondering", "Stroking chin", "Consulting the vibes"],
};

/** `seat` keeps two creatures side by side from saying the same thing. */
export function verb(role: Role, elapsedMs: number, seat = 0): string {
  const list = VERBS[role];
  return list[(Math.floor(elapsedMs / 3500) + seat * 2) % list.length];
}
