// Task 9 (Francis, 2026-12): extend the "LaTeX delimiter rules — STRICT:"
// block in both creatingAssignmentPrompt and creatingTestPrompt with an
// explicit "wrap every piece of math" clause. The earlier
// appendLatexRuleToTestPrompt.js covered unbalanced \left/\right; this
// one covers the related failure mode where Gemini writes bare math
// characters in prose ("x = 5", "√9", "2^n") without wrapping them.
//
// Idempotent on the clause marker. Also invalidates the aiConfig cache
// (defensive — these fields are read directly by the generation path
// without caching, but it's cheap).
//
// Usage: node scripts/appendWrapMathRule.js

import "dotenv/config";
import mongoose from "mongoose";
import StandardPrompt from "../models/standardPromptModel.js";
import { invalidateAiConfigCache } from "../utils/aiConfig.js";

const CLAUSE_MARKER = "Wrap EVERY piece of math";
const CLAUSE = `- ${CLAUSE_MARKER} — including single variables (x, y, n), exponents (x^2), subscripts, equalities (x = 5), roots (\\sqrt{9}), fractions, Greek letters (\\pi, \\theta) and comparison operators (\\leq, \\geq, \\pm, \\times, \\div) — inside \\( \\) inline delimiters (or \\[ \\] for display). Never leave bare math characters (^, _, =, √, ≤, ≥, ±, ×, ÷, bare \\frac/\\sqrt/\\sum etc.) in prose. Example: write "find \\(x\\) when \\(2^n = 16\\)" NOT "find x when 2^n = 16".`;

async function patchField(doc, field) {
  const current = doc[field] || "";
  if (current.includes(CLAUSE_MARKER)) {
    console.log(`  ${field}: clause already present — no change (${current.length} chars).`);
    return false;
  }
  const next = current.trim()
    ? `${current.trimEnd()}\n${CLAUSE}`
    : CLAUSE;
  doc[field] = next;
  console.log(`  ${field}: ${current.length} → ${next.length} chars (clause appended).`);
  return true;
}

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing from environment. Aborting.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  const doc = await StandardPrompt.findOne({ key: "global" });
  if (!doc) {
    console.error("No StandardPrompt doc found. Aborting.");
    await mongoose.disconnect();
    process.exit(1);
  }

  console.log("Patching prompts:");
  const changed1 = await patchField(doc, "creatingAssignmentPrompt");
  const changed2 = await patchField(doc, "creatingTestPrompt");

  if (changed1 || changed2) {
    await doc.save();
    invalidateAiConfigCache();
    console.log("Saved. aiConfig cache invalidated.");
  } else {
    console.log("Nothing changed — both prompts already carry the clause.");
  }

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
