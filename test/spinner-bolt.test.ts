import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const cssContent = readFileSync("vscode/media/chat.css", "utf-8");

test("BUG DETECTION: spinner bolt animation should NOT use steps(1, end) - it collapses intermediate keyframes", () => {
  // This test detects the bug: steps(1, end) holds opacity at 1 for nearly the whole
  // cycle and snaps at the end, so intermediate fades never render.
  const boltRuleMatch = cssContent.match(/#spinner \.bolt g\s*\{[^}]*animation[^}]*\}*/m);
  assert.ok(boltRuleMatch, "should find #spinner .bolt g animation rule");
  
  const animationValue = boltRuleMatch![0].match(/animation:\s*([^;]+);/m);
  assert.ok(animationValue, "should find animation property");
  
  // CHECK FOR BUG: steps(1, end) collapses intermediate keyframes
  // This assertion FAILS if bug exists (steps(1, end) is present)
  assert.ok(!animationValue![1].includes("steps(1, end)"), 
    "BUG DETECTED: animation uses steps(1, end) which collapses intermediate keyframes");
});

test("BUG DETECTION: keyframes charge should have intermediate fade at 30%", () => {
  // Verify keyframes have intermediate stop that gets lost with steps(1, end)
  const hasIntermediateOpacity = /30%\s*\{\s*opacity:\s*0\.6/m.test(cssContent);
  const hasStartOpacity = /0%\s*\{\s*opacity:\s*1/m.test(cssContent);
  const hasEndOpacity = /100%\s*\{\s*opacity:\s*0\.28/m.test(cssContent);
  
  // These keyframes exist and should be visible with valid timing function
  assert.ok(hasStartOpacity, "keyframes should define start opacity 1 at 0%");
  assert.ok(hasIntermediateOpacity, "keyframes should define intermediate opacity 0.6 at 30%");
  assert.ok(hasEndOpacity, "keyframes should define end opacity 0.28 at 100%");
  
  // The intermediate fade exists in keyframes but is never seen with steps(1, end)
});

test("FIX VERIFICATION: spinner bolt animation should use smooth timing for fade cascade", () => {
  // After fix, the animation should allow intermediate keyframes to render
  // Either by using linear timing or no steps() function at all
  const boltRuleMatch = cssContent.match(/#spinner \.bolt g\s*\{[^}]*animation[^}]*\}*/m);
  assert.ok(boltRuleMatch, "should find #spinner .bolt g animation rule");
  
  const animationStr = boltRuleMatch![0];
  
  // Should NOT use steps(1, end)
  assert.ok(!animationStr.match(/steps\(1,\s*end\)/),
    "animation should NOT use steps(1, end)");
  
  // Should either have linear timing or no steps() at all
  const hasValidTiming = animationStr.includes("linear") || !animationStr.match(/steps\s*\(/);
  
  assert.ok(hasValidTiming, 
    "animation should use linear or no steps() to allow intermediate keyframes to render");
});