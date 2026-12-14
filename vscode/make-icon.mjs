// Draws the icons from Kanmuru's own pixel art: node vscode/make-icon.mjs
import { writeFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";
import { ART } from "../src/ui/art.ts";
import { PALETTE } from "../src/ui/mascots.ts";

const art = ART.kanmuru;
const [wide, tall] = [art[0].length, art.length];
const rgb = (letter) => PALETTE[letter].split(";").map(Number);
const media = new URL("./media/", import.meta.url);

/** `colored` off leaves eyes and mouth as holes: VS Code paints the activity bar icon one color. */
function svg(colored) {
  const size = Math.max(wide, tall) + 2;
  const [left, top] = [(size - wide) / 2, (size - tall) / 2];
  const cells = art.flatMap((row, y) =>
    [...row].flatMap((letter, x) => {
      if (letter === "." || (!colored && (letter === "k" || letter === "W"))) return [];
      const fill = colored ? `rgb(${rgb(letter).join(",")})` : "currentColor";
      return [`<rect x="${left + x}" y="${top + y}" width="1" height="1" fill="${fill}"/>`];
    }),
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges">${cells.join("")}</svg>\n`;
}

/** A transparent square PNG with each art pixel drawn `scale` wide. */
function png(size) {
  const scale = Math.floor(size / Math.max(wide, tall));
  const [left, top] = [Math.floor((size - wide * scale) / 2), Math.floor((size - tall * scale) / 2)];
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const letter = art[Math.floor((y - top) / scale)]?.[Math.floor((x - left) / scale)];
      if (!letter || letter === ".") continue;
      raw.set([...rgb(letter), 255], y * (size * 4 + 1) + 1 + x * 4);
    }
  }
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

writeFileSync(new URL("icon.svg", media), svg(true));
writeFileSync(new URL("activity.svg", media), svg(false));
writeFileSync(new URL("icon.png", media), png(256));
