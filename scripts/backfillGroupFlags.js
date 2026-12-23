// Task 9 (Francis, 2026-12): one-shot backfill for `isGroup` + `isGroupAdmin`
// on users created BEFORE this task shipped.
//
// Two groups of users to patch:
//   1. Every User with userRole === "schoolAdmin" AND an active Subscription
//      pointing at a School plan   → isGroup: true, isGroupAdmin: true
//   2. Every User with userRole === "teacher" AND schoolAdminId set
//      (i.e. created by an SA)     → isGroup: true, isGroupAdmin: false
//
// Idempotent — the $set mutators are no-ops when the flags already carry
// the target values. Prints a per-bucket count before and after so we can
// eyeball the numbers.
//
// Usage: node scripts/backfillGroupFlags.js

import "dotenv/config";
import mongoose from "mongoose";
import User from "../models/user.js";
import Subscription from "../models/SubscriptionModel.js";
import Plan from "../models/PlanModel.js";

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing from environment. Aborting.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  // Bucket 1 — School Admins with an active school-category subscription.
  const schoolPlanIds = (
    await Plan.find({ planCategory: "school" }).select("_id").lean()
  ).map((p) => p._id);
  const activeSaSubs = await Subscription.find({
    status: "active",
    planType: { $in: schoolPlanIds },
  })
    .select("userId")
    .lean();
  const saUserIds = activeSaSubs.map((s) => s.userId).filter(Boolean);
  const saResult = await User.updateMany(
    { _id: { $in: saUserIds }, userRole: "schoolAdmin" },
    { $set: { isGroup: true, isGroupAdmin: true } },
  );
  console.log(
    `SA backfill: ${saUserIds.length} candidate(s), ${saResult.modifiedCount} modified.`,
  );

  // Bucket 2 — teachers added by an SA (schoolAdminId set).
  const teacherResult = await User.updateMany(
    { userRole: "teacher", schoolAdminId: { $ne: null } },
    { $set: { isGroup: true, isGroupAdmin: false } },
  );
  console.log(
    `Group-teacher backfill: ${teacherResult.matchedCount} candidate(s), ${teacherResult.modifiedCount} modified.`,
  );

  // Sanity read-back.
  const [groupSas, groupTeachers] = await Promise.all([
    User.countDocuments({ isGroup: true, isGroupAdmin: true }),
    User.countDocuments({ isGroup: true, isGroupAdmin: false }),
  ]);
  console.log("\nPost-backfill totals:");
  console.log(`  isGroup && isGroupAdmin : ${groupSas}`);
  console.log(`  isGroup && !isGroupAdmin: ${groupTeachers}`);

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
