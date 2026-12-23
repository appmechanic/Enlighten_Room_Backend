// One-shot diagnostic for Dolly: list teachers whose passwords were
// double-hashed by the single-create Add Teacher dialog before commit
// e43be5e shipped (2026-12-23 16:28 IST). Any teacher with schoolAdminId
// set AND createdAt before the cutoff is a candidate for a reset.
//
// We can't deterministically tell single-create from bulk-upload from
// the DB alone (both paths write the same shape, and bcrypt hashes
// don't carry a "hashed twice" marker). But: the bulk path writes via
// User.insertMany() which bypasses the pre-save hook, so bulk-added
// teachers have single-hashed (working) passwords. The single-create
// path uses User.create() which triggered the hook, double-hashing.
//
// Only reliable server-side signal distinguishing the two paths is
// timing + manual review. This script shows every candidate so Dolly
// can decide which are real vs. test accounts.
//
// Usage: node scripts/listDoubleHashedTeachers.js

import "dotenv/config";
import mongoose from "mongoose";
import User from "../models/user.js";

const FIX_SHIPPED_AT = new Date("2026-12-23T11:00:00Z"); // commit landed ~10:58 UTC, pad a few minutes

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing. Aborting.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  const candidates = await User.find({
    userRole: "teacher",
    schoolAdminId: { $ne: null },
    createdAt: { $lt: FIX_SHIPPED_AT },
  })
    .select(
      "_id email firstName lastName userName schoolAdminId schoolId createdAt",
    )
    .populate({ path: "schoolAdminId", select: "email firstName lastName" })
    .sort({ createdAt: 1 })
    .lean();

  console.log(
    `Candidates — teachers added under an SA before double-hash fix (${FIX_SHIPPED_AT.toISOString()}):`,
  );
  console.log(`Total: ${candidates.length}`);
  console.log("");

  if (candidates.length === 0) {
    console.log("No candidates found. Either all SA-added teachers were created");
    console.log("after the fix, OR the roster is empty on prod.");
    await mongoose.disconnect();
    return;
  }

  // Heuristic: yopmail = test / throwaway. Anything else is probably real.
  const looksLikeTest = (email) =>
    /@yopmail\.com$|@example\.com$|^test[-._]/i.test(String(email || ""));

  console.log(
    "email                                    | SA email                    | added at             | likely",
  );
  console.log(
    "-----------------------------------------+-----------------------------+----------------------+--------",
  );
  for (const t of candidates) {
    const flag = looksLikeTest(t.email) ? "TEST" : "REAL?";
    const sa = t.schoolAdminId?.email || "(sa deleted)";
    const when = t.createdAt?.toISOString?.().slice(0, 19).replace("T", " ") || "";
    console.log(
      `${(t.email || "").padEnd(40)} | ${sa.padEnd(27)} | ${when.padEnd(20)} | ${flag}`,
    );
  }
  console.log("");
  console.log("Notes:");
  console.log("- `TEST` = email on @yopmail.com / @example.com / starts with 'test'");
  console.log("- `REAL?` = anything else — review manually before resetting");
  console.log("- Bulk-upload path (insertMany) was NOT affected — only single-dialog creates");
  console.log("- Reset path: scripts/resetSchoolAdminPassword.js (now reads SA_EMAIL + SA_PASSWORD env)");

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
