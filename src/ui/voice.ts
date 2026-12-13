/** Kanmuru's goofy verbs. One per job, swapped every few seconds. */
import type { Role } from "../types.ts";

const VERBS: Record<Role, string[]> = {
  plan: ["Galaxy-braining", "Snooping around", "Plotting a little heist", "Doodling the master plan", "Herding thoughts"],
  work: ["Yoinking", "Bonking keys", "Zooming", "Paw-typing", "Goblin-coding", "Speedrunning", "Button-mashing"],
  review: ["Squinting", "Nitpicking", "Side-eyeing", "Sniffing for bugs", "Judging politely"],
  advise: ["Stroking chin", "Consulting the vibes", "Phoning a friend"],
  side: ["Sleuthing", "Scouting ahead", "Rummaging"],
};

/** `seat` keeps two creatures side by side from saying the same thing. */
export function verb(role: Role, elapsedMs: number, seat = 0): string {
  const list = VERBS[role];
  return list[(Math.floor(elapsedMs / 3500) + seat * 2) % list.length];
}
