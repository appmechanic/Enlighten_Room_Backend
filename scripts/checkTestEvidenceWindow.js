// One-shot diagnostic: list lessons + classwork questions + assignments
// in a classroom within a date range, so we can confirm a Create Test
// generation will actually have evidence to feed Gemini (the test prompt
// relies on evidenceBundle.classworkQuestions + evidenceBundle.assignmentQuestions).
//
// Usage:
//   CLASSROOM_ID=6abbb62ddcabe847464d4a65 \
//   FROM=2026-12-09 TO=2026-12-23 \
//     node scripts/checkTestEvidenceWindow.js

import "dotenv/config";
import mongoose from "mongoose";
import Classroom from "../models/classroomModel.js";
import Session from "../models/SessionModel.js";
import Classwork from "../models/ClassworkModel.js";
import Assignment from "../models/AssignmentModel.js";

const CLASSROOM_ID = process.env.CLASSROOM_ID;
const FROM = process.env.FROM ? new Date(`${process.env.FROM}T00:00:00Z`) : null;
const TO = process.env.TO ? new Date(`${process.env.TO}T23:59:59Z`) : null;

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing. Aborting.");
    process.exit(1);
  }
  if (!CLASSROOM_ID || !FROM || !TO) {
    console.error("CLASSROOM_ID, FROM (YYYY-MM-DD), TO (YYYY-MM-DD) required.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  const classroom = await Classroom.findById(CLASSROOM_ID)
    .select("_id name teacherId")
    .lean();
  if (!classroom) {
    console.error(`No classroom found for id ${CLASSROOM_ID}. Aborting.`);
    await mongoose.disconnect();
    process.exit(1);
  }
  console.log(`Classroom: ${classroom.name}  (teacherId=${classroom.teacherId})`);
  console.log(`Window: ${FROM.toISOString()} → ${TO.toISOString()}`);
  console.log("");

  // Sessions in the window (these are the "lessons" the UI talks about).
  const sessions = await Session.find({
    classroomId: CLASSROOM_ID,
    $or: [
      { startTime: { $gte: FROM, $lte: TO } },
      { scheduledAt: { $gte: FROM, $lte: TO } },
      { createdAt: { $gte: FROM, $lte: TO } },
    ],
  })
    .select("_id topic startTime scheduledAt createdAt")
    .lean();
  console.log(`Sessions in window: ${sessions.length}`);
  for (const s of sessions) {
    const when = s.startTime || s.scheduledAt || s.createdAt;
    console.log(`  • ${s._id}  topic="${s.topic || ""}"  at=${when?.toISOString?.() || when}`);
  }
  console.log("");

  // Classwork questions attached to those sessions.
  const sessionIds = sessions.map((s) => s._id);
  const classwork = await Classwork.find({
    roomId: { $in: sessionIds.map(String) },
  })
    .select("_id roomId question questionText format createdAt")
    .lean();
  console.log(`Classwork questions tied to those sessions: ${classwork.length}`);
  classwork.slice(0, 10).forEach((q, i) => {
    const txt = (q.questionText || q.question || "(no text)").slice(0, 80);
    console.log(`  ${i + 1}. [${q.format}] ${txt}${txt.length === 80 ? "…" : ""}`);
  });
  if (classwork.length > 10) console.log(`  ... (+${classwork.length - 10} more)`);
  console.log("");

  // Assignments created in the window.
  const assignments = await Assignment.find({
    classroomId: CLASSROOM_ID,
    createdAt: { $gte: FROM, $lte: TO },
  })
    .select("_id title assignments createdAt")
    .lean();
  const totalSubAssign = assignments.reduce(
    (n, a) => n + (Array.isArray(a.assignments) ? a.assignments.length : 0),
    0,
  );
  console.log(`Assignments in window: ${assignments.length}  (${totalSubAssign} sub-assignments)`);
  for (const a of assignments) {
    const subs = Array.isArray(a.assignments) ? a.assignments : [];
    console.log(
      `  • ${a._id}  title="${a.title || ""}"  subs=${subs.length}  at=${a.createdAt?.toISOString?.()}`,
    );
  }
  console.log("");

  // Verdict: can Gemini actually generate test questions here?
  const totalEvidence = classwork.length + totalSubAssign;
  console.log("—".repeat(60));
  if (totalEvidence === 0) {
    console.log("⚠  ZERO evidence in this window. Test generation will likely fail or produce");
    console.log("   generic questions. Widen the date range or pick a classroom with lessons.");
  } else {
    console.log(`✓ Evidence available: ${classwork.length} classwork Q + ${totalSubAssign} assignment sub-tasks`);
    console.log("  Gemini has material to riff on for the test generation.");
  }

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
