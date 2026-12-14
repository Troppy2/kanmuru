// Copies the pixel art from src/ui into media/critters.js, so the panel needs no build step.
// node vscode/make-critters.mjs
import { writeFileSync } from "node:fs";
import { ART } from "../src/ui/art.ts";
import { PALETTE, CAST, SPARES } from "../src/ui/mascots.ts";

const rgb = Object.fromEntries(Object.entries(PALETTE).map(([k, v]) => [k, `rgb(${v.split(";").join(",")})`]));
const data = { art: ART, palette: rgb, cast: CAST, spares: SPARES };
writeFileSync(new URL("./media/critters.js", import.meta.url), `// Made by make-critters.mjs from src/ui/art.ts and mascots.ts. Do not edit.\nwindow.KANMURU_CRITTERS = ${JSON.stringify(data)};\n`);
console.log("media/critters.js", Object.keys(ART).length, "sprites");
