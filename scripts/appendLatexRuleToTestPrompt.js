// One-shot: append the Task 9 LaTeX delimiter rules block to the
// Creating Test Standard Prompt, mirroring what we already pasted into
// the Creating Assignment Standard Prompt via the admin UI. Gemini can
// emit the same unbalanced `\left` / `\right` in test questions as in
// assignment questions, and the prompt-level prevention only fires for
// whichever prompt the generator is using.
//
// Idempotent — if the block is already present (by header match), the
// script bails without modifying the field. Also invalidates the
// in-process aiConfig cache so the next test-generation call picks up
// the new text without a server restart.
//
// Usage: node scripts/appendLatexRuleToTestPrompt.js

import "dotenv/config";
import mongoose from "mongoose";
import StandardPrompt from "../models/standardPromptModel.js";
import { invalidateAiConfigCache } from "../utils/aiConfig.js";

const LATEX_RULE_HEADER = "LaTeX delimiter rules — STRICT:";
const LATEX_RULE_BLOCK = `LaTeX delimiter rules — STRICT:
- Every \\left( \\left[ \\left\\{ or \\left| MUST be closed with a matching \\right) \\right] \\right\\} or \\right| inside the SAME math segment (between the same pair of $…$, \\(…\\) or \\[…\\]). Never leave a \\left unmatched.
- If a parenthesis does not need auto-sizing, write a plain ( ) instead of \\left( \\right).
- Only ever use the literal \\left and \\right commands — never ight, never \\\\right, never any variant.
- Never split one math expression across two math segments (do not close \\) in the middle and reopen with a new \\().`;

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing from environment. Aborting.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  const doc = await StandardPrompt.findOne({ key: "global" });
  if (!doc) {
    console.error("No StandardPrompt doc found with key 'global'. Aborting.");
    await mongoose.disconnect();
    process.exit(1);
  }

  const current = doc.creatingTestPrompt || "";
  console.log(`Current creatingTestPrompt length: ${current.length} chars`);

  if (current.includes(LATEX_RULE_HEADER)) {
    console.log("LaTeX rule block already present — no changes made.");
    await mongoose.disconnect();
    return;
  }

  if (!current.trim()) {
    console.log(
      "creatingTestPrompt is empty. Writing just the rule block (admin can still add teacher-facing structure later).",
    );
    doc.creatingTestPrompt = LATEX_RULE_BLOCK;
  } else {
    doc.creatingTestPrompt = `${current.trimEnd()}\n${LATEX_RULE_BLOCK}`;
  }

  await doc.save();
  invalidateAiConfigCache();

  console.log(`New creatingTestPrompt length: ${doc.creatingTestPrompt.length} chars`);
  console.log("Appended LaTeX delimiter rules block to Creating Test prompt.");
  console.log("aiConfig cache invalidated — next test-create call picks up the new text.");

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
