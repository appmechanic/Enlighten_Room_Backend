// Quick inspection: what are maxClassrooms values on current plans?
// Determines whether the new createClassroom gate is a no-op (all plans
// have maxClassrooms: null) or could actually fire on existing users
// who already exceed the cap (regression risk).
//
// Usage: node scripts/checkMaxClassroomsValues.js

import "dotenv/config";
import mongoose from "mongoose";
import Plan from "../models/PlanModel.js";
import Subscription from "../models/SubscriptionModel.js";
import Classroom from "../models/classroomModel.js";

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing. Aborting.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  const plans = await Plan.find({ status: "active" })
    .select("_id name planType planCategory limits.maxClassrooms")
    .sort({ planCategory: 1, priceMonthly: 1 })
    .lean();

  console.log("Active plans — maxClassrooms values:");
  for (const p of plans) {
    const cap = p.limits?.maxClassrooms;
    const capDisplay =
      cap == null ? "unlimited (null)" : `${cap} classrooms`;
    console.log(
      `  ${(p.planCategory || "?").padEnd(12)} ${p.name.padEnd(28)} ${capDisplay}`,
    );
  }

  const plansWithCap = plans.filter((p) => p.limits?.maxClassrooms != null);
  if (plansWithCap.length === 0) {
    console.log("");
    console.log("✓ No plans have a maxClassrooms cap set. The new gate is a");
    console.log("  no-op for every current subscriber → ZERO regression risk.");
    console.log("  The gate only starts firing if an admin edits a plan to");
    console.log("  add a maxClassrooms value later.");
    await mongoose.disconnect();
    return;
  }

  console.log("");
  console.log(
    `${plansWithCap.length} plan(s) have a maxClassrooms cap — checking subscribers…`,
  );
  for (const p of plansWithCap) {
    const subs = await Subscription.find({
      planType: p._id,
      status: "active",
    })
      .select("userId")
      .lean();
    console.log(
      `  "${p.name}" (${subs.length} active subscriber(s), cap=${p.limits.maxClassrooms})`,
    );
    for (const s of subs) {
      const count = await Classroom.countDocuments({ teacherId: s.userId });
      const flag = count >= p.limits.maxClassrooms ? "⚠  AT/OVER CAP" : "ok";
      console.log(
        `    userId=${s.userId}  current=${count}/${p.limits.maxClassrooms}  ${flag}`,
      );
    }
  }

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
