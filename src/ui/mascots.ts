/** Who plays which model, and how the pixel art is drawn in a terminal. */
import { ART } from "./art.ts";

const ESC = String.fromCharCode(27);

/** Nosey's sprite colors. Ink is lifted so outlines still show on a dark screen. */
export const PALETTE: Record<string, string> = {
  "#": "113;131;85", d: "113;131;85", D: "135;152;106", m: "151;169;124", l: "207;225;185", b: "207;225;185",
  w: "233;245;219", W: "255;255;255", k: "74;89;62", e: "74;89;62", n: "74;89;62", r: "196;84;72",
  y: "233;180;76", c: "181;125;44", i: "96;150;176", I: "96;150;176", s: "141;152;156", p: "201;184;239",
  P: "201;184;239", o: "242;184;198", g: "88;150;96",
  // Kanmuru's own
  f: "226;242;255", a: "110;198;255", z: "255;220;82",
};

export interface Mascot {
  art: string;
  /** For the model's name wherever it appears. */
  rgb: [number, number, number];
}

export const CAST: [match: string, art: string, rgb: [number, number, number]][] = [
  ["opus", "heap-king", [233, 180, 76]],
  ["sonnet", "halving-owl", [201, 184, 239]],
  ["haiku", "pip", [255, 214, 102]],
  ["fable", "glyph-weaver", [180, 170, 235]],
  ["pickle", "squeeze-toad", [151, 190, 110]],
  ["deepseek", "leak-jelly", [120, 190, 225]],
  ["nemotron", "matrix-moth", [96, 214, 196]],
];
export const SPARES = ["quill", "moss", "loop-snail", "tally-beetle", "peak-goat", "stretch-worm", "xor-imp", "node-spider", "null-ghost", "off-by-one", "bucket-mimic", "calendar-crab"];

/** The same model always gets the same creature. */
export function mascotFor(model: string): Mascot {
  const name = model.toLowerCase();
  const known = CAST.find(([match]) => name.includes(match));
  if (known) return { art: known[1], rgb: known[2] };
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return { art: SPARES[hash % SPARES.length], rgb: [242, 184, 198] };
}

export const artWidth = (art: string) => Math.max(...ART[art].map((row) => row.length));

/** Nosey's greens, repainted in shades of one color. */
function shades([r, g, b]: Mascot["rgb"]): Record<string, string> {
  const dim = (by: number) => [r, g, b].map((v) => Math.round(v * by)).join(";");
  const pale = (by: number) => [r, g, b].map((v) => Math.round(v + (255 - v) * by)).join(";");
  return { "#": dim(0.7), d: dim(0.7), D: dim(0.82), m: dim(0.96), l: pale(0.5), b: pale(0.5), w: pale(0.75), k: dim(0.48), e: dim(0.48), n: dim(0.48) };
}

/** Two pixel rows per line, using half blocks. */
export function drawPixels(rows: readonly string[], color: boolean, palette = PALETTE): string[] {
  const size = Math.max(...rows.map((row) => row.length));
  const lines: string[] = [];
  for (let y = 0; y < rows.length; y += 2) {
    let line = "";
    for (let x = 0; x < size; x++) {
      const top = palette[rows[y][x] ?? "."];
      const bottom = palette[rows[y + 1]?.[x] ?? "."];
      if (!top && !bottom) line += " ";
      else if (!color) line += top && bottom ? "█" : top ? "▀" : "▄";
      else if (top && bottom && top !== bottom) line += `${ESC}[38;2;${top};48;2;${bottom}m▀${ESC}[0m`;
      else line += `${ESC}[38;2;${top ?? bottom}m${top && bottom ? "█" : top ? "▀" : "▄"}${ESC}[0m`;
    }
    lines.push(line);
  }
  return lines;
}

/** `lift` moves the creature up by one pixel, which is the whole hop animation. */
export function drawArt(art: string, color: boolean, lift = false, tint?: Mascot["rgb"]): string[] {
  const blank = ".".repeat(artWidth(art));
  const rows = lift ? [...ART[art], blank] : [blank, ...ART[art]];
  if (rows.length % 2) rows.unshift(blank);
  return drawPixels(rows, color, tint ? { ...PALETTE, ...shades(tint) } : PALETTE);
}
