// One-shot diagnostic for Task 9: hunt for the Assignment/Test question that
// Francis screenshotted with a red MathJax "Extra \left or missing \right"
// error. Searches by content hints (e^{-x}, cos(6x), product rule) and also
// flags any question whose \left count !== \right count so we can see other
// stuck questions.
//
// Usage: node scripts/findUnbalancedLatexQuestion.js

import "dotenv/config";
import mongoose from "mongoose";
import Question from "../models/QuestionModel.js";
import Classwork from "../models/ClassworkModel.js";

function countOcc(s, needle) {
  if (typeof s !== "string") return 0;
  const parts = s.split(needle);
  return parts.length - 1;
}

function isUnbalanced(s) {
  if (typeof s !== "string") return false;
  const left = (s.match(/\\left(?![a-zA-Z])/g) || []).length;
  const right = (s.match(/\\right(?![a-zA-Z])/g) || []).length;
  return left !== right;
}

function matchesFrancis(s) {
  if (typeof s !== "string") return false;
  // Francis's screenshot: derivative of e^{-x} cos(6x) by product rule
  const hasEx = /e\^\{?\-?x\}?/.test(s) || /e\^\{-x\}/.test(s);
  const hasCos6x = /\\?cos\s*\(?\s*6\s*x/.test(s);
  const hasProduct = /product\s*rule/i.test(s);
  return hasEx && (hasCos6x || hasProduct);
}

function dumpQuestion(label, q, parentId) {
  console.log("—".repeat(80));
  console.log(`[${label}] parent=${parentId} qId=${q._id}`);
  if (q.subTitle) console.log(`subTitle: ${q.subTitle}`);
  if (q.format) console.log(`format: ${q.format}`);
  const qt = q.questionText || q.question || "";
  const sol = q.solution || q.solutionText || "";
  const ca = q.correctAnswer;
  const left = (qt.match(/\\left(?![a-zA-Z])/g) || []).length;
  const right = (qt.match(/\\right(?![a-zA-Z])/g) || []).length;
  const solLeft = (sol.match(/\\left(?![a-zA-Z])/g) || []).length;
  const solRight = (sol.match(/\\right(?![a-zA-Z])/g) || []).length;
  console.log(`questionText.\\left=${left}  \\right=${right}  (balanced: ${left === right})`);
  console.log(`solution.\\left=${solLeft}  \\right=${solRight}  (balanced: ${solLeft === solRight})`);
  console.log("questionText:");
  console.log(qt);
  if (sol) {
    console.log("solution:");
    console.log(sol);
  }
  if (ca !== undefined && ca !== null) {
    console.log("correctAnswer:");
    console.log(JSON.stringify(ca));
  }
  if (q.options && Array.isArray(q.options) && q.options.length) {
    console.log("options:");
    console.log(JSON.stringify(q.options));
  }
}

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing from environment. Aborting.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  let francisHits = 0;
  let unbalancedHits = 0;

  // --- Question collection (assignment + test questions live here) ---
  const questions = await Question.find({})
    .select(
      "_id classroomId assignmentId testId type questionText solution options blanks correctAnswer createdAt",
    )
    .lean();
  console.log(`Scanning ${questions.length} Question docs…`);

  for (const q of questions) {
    const qt = q.questionText || "";
    const sol = q.solution || "";
    const parentId = q.assignmentId
      ? `assignment:${q.assignmentId}`
      : q.testId
      ? `test:${q.testId}`
      : `classroom:${q.classroomId}`;
    if (matchesFrancis(qt) || matchesFrancis(sol)) {
      dumpQuestion("QUESTION:FRANCIS", q, parentId);
      francisHits += 1;
      continue;
    }
    if (isUnbalanced(qt) || isUnbalanced(sol)) {
      dumpQuestion("QUESTION:UNBALANCED", q, parentId);
      unbalancedHits += 1;
    }
  }

  // --- Classwork (live-class), in case this came from AI question generator ---
  const classworks = await Classwork.find({ aiGenerated: true })
    .select("_id question questionText solution format roomId")
    .lean();
  for (const cw of classworks) {
    const qt = cw.questionText || cw.question || "";
    const sol = cw.solution || "";
    if (matchesFrancis(qt) || matchesFrancis(sol)) {
      dumpQuestion("CLASSWORK:FRANCIS", cw, cw.roomId);
      francisHits += 1;
      continue;
    }
    if (isUnbalanced(qt) || isUnbalanced(sol)) {
      dumpQuestion("CLASSWORK:UNBALANCED", cw, cw.roomId);
      unbalancedHits += 1;
    }
  }

  console.log("—".repeat(80));
  console.log(`Francis-match hits: ${francisHits}`);
  console.log(`Unbalanced-LaTeX hits: ${unbalancedHits}`);

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
