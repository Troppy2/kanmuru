import { welcome } from "./src/ui/views.ts";

const info = {
  project: "test-project",
  lead: "opus",
  workers: ["sonnet", "haiku"],
  reviewer: "opus",
  test: "npm test",
  setup: "npm install",
};

function paint(tone: string, text: string, bold = false): string {
  return text;
}

const width = 116;
const poses = new Set<string>();
const lineCounts = new Map<number, number>();

for (let beat = 0; beat < 48; beat++) {
  const output = welcome(info, width, paint, false, beat);
  const lines = output.split("\n");
  
  // Find the mascot art lines - they're between the title box and the separator
  const startIdx = lines.findIndex(l => l.includes("╭─"));
  const endIdx = lines.findIndex(l => l.includes("├"));
  if (startIdx >= 0 && endIdx >= 0) {
    const mascotSection = lines.slice(startIdx + 2, endIdx); // skip title and empty line
    // The first few lines should be the mascot art (6 lines since drawPixels combines 2 rows)
    let foundArt = false;
    let count = 0;
    for (let i = 0; i < mascotSection.length; i++) {
      const line = mascotSection[i];
      if (line.includes("kanmuru-perked") || line.includes("kanmuru-blink") || (line.includes("kanmuru") && !line.includes("Kanmuru"))) {
        foundArt = true;
        if (line.includes("perked")) poses.add("kanmuru-perked");
        else if (line.includes("blink")) poses.add("kanmuru-blink");
        else poses.add("kanmuru");
      }
      if (foundArt) {
        if (line.trim() === "" || line.includes("▔") || line.includes("opus") || line.includes("sonnet") || line.includes("haiku")) {
          break;
        }
        count++;
      }
    }
    if (count > 0) {
      lineCounts.set(count, (lineCounts.get(count) || 0) + 1);
    }
  }
}

console.log("Distinct poses found:", Array.from(poses));
console.log("Line counts:", Object.fromEntries(lineCounts));
console.log("More than 2 distinct poses:", poses.size > 2);
console.log("All poses have same line count:", lineCounts.size === 1);