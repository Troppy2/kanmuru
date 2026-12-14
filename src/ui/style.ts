/** Colors and text measuring for the session. */
const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, "g");

type Rgb = [number, number, number];
const TONES = {
  blue: [108, 198, 255],
  violet: [184, 166, 255],
  green: [126, 226, 168],
  amber: [255, 204, 102],
  red: [255, 123, 138],
  gray: [128, 138, 150],
} satisfies Record<string, Rgb>;
export type Tone = keyof typeof TONES;

export type Paint = (tone: Tone | Rgb, text: string, bold?: boolean) => string;

export const painter =
  (color: boolean): Paint =>
  (tone, text, bold = false) => {
    if (!color || !text) return text;
    const rgb = Array.isArray(tone) ? tone : TONES[tone];
    return `${ESC}[${bold ? "1;" : ""}38;2;${rgb.join(";")}m${text}${ESC}[0m`;
  };

/** A word with a bright band sweeping across it, one step per frame, like the panel's shimmer. */
export function shimmer(paint: Paint, rgb: Rgb, text: string, frame: number, color: boolean): string {
  if (!color) return paint(rgb, text, true);
  const chars = [...text];
  const at = (frame % (chars.length + 8)) - 4;
  return chars
    .map((char, i) => {
      const near = Math.max(0, 1 - Math.abs(i - at) / 2.5);
      const lit = rgb.map((v) => Math.round(v + (255 - v) * near * 0.7)) as Rgb;
      return paint(lit, char, true);
    })
    .join("");
}

export const bold = (color: boolean, text: string) => (color ? `${ESC}[1m${text}${ESC}[0m` : text);

export const strip = (text: string) => text.replace(ANSI, "");

/** Text from a model or a file must not be able to drive the terminal. */
export const clean = (text: string) =>
  strip(text)
    .replace(/\t/g, "  ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");

/** No control characters or line breaks: safe to draw and to type for you. */
export const printable = (text: string) => !/[\u0000-\u001f\u007f-\u009f]/.test(text);

export function charWidth(char: string): number {
  const c = char.codePointAt(0)!;
  if ((c >= 0x300 && c <= 0x36f) || c === 0x200d || (c >= 0xfe00 && c <= 0xfe0f)) return 0;
  const wide =
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe4f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f300 && c <= 0x1faff) ||
    (c >= 0x20000 && c <= 0x3fffd);
  return wide ? 2 : 1;
}

export const width = (text: string) => [...strip(text)].reduce((sum, c) => sum + charWidth(c), 0);

/** Cuts plain text to fit, with an ellipsis. Paint it afterwards. */
export function fit(text: string, max: number): string {
  const one = text.replace(/\n/g, " ");
  if (width(one) <= max) return one;
  let out = "";
  for (const char of one) {
    if (width(out + char) > max - 1) break;
    out += char;
  }
  return max > 0 ? `${out}…` : "";
}

export const pad = (text: string, size: number) => text + " ".repeat(Math.max(0, size - width(text)));

/** Word wrap for plain text. Long words are broken. */
export function wrap(text: string, max: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (let word of paragraph.split(" ")) {
      if (line && width(line) + 1 + width(word) > max) {
        out.push(line);
        line = "";
      }
      while (width(word) > max) {
        let head = "";
        for (const char of word) {
          if (width(head + char) > max) break;
          head += char;
        }
        if (!head) break;
        out.push(head);
        word = word.slice(head.length);
      }
      line = line ? `${line} ${word}` : word;
    }
    out.push(line);
  }
  return out;
}

export function gradient(paint: Paint, text: string, strong = true): string {
  const chars = [...text];
  const [from, to] = [TONES.blue, TONES.violet];
  return chars
    .map((char, i) => {
      if (char === " ") return char;
      const t = chars.length > 1 ? i / (chars.length - 1) : 0;
      return paint(from.map((v, k) => Math.round(v + (to[k] - v) * t)) as Rgb, char, strong);
    })
    .join("");
}
