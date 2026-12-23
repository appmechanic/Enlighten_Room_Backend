// Seeds an active Subscription for the test schoolAdmin (plipop@yopmail.com)
// pointing at the smallest-cap School plan so we can smoke-test the Add
// Teacher end-to-end flow. Mirrors what Task 5/6 did for Admin Dummy on
// the individual side.
//
// The Add Teacher API in schoolAdminTeacherController.js reads the SA's
// active subscription → plan.limits.maxTeachers; without a subscription,
// the cap is 0 and the Add button is dimmed with "You've reached the
// seat cap". Script creates (or revives) a Subscription doc so the cap
// becomes the plan's maxTeachers.
//
// Usage: node scripts/seedSchoolAdminSubscription.js

import "dotenv/config";
import mongoose from "mongoose";
import User from "../models/user.js";
import Plan from "../models/PlanModel.js";
import Subscription from "../models/SubscriptionModel.js";
import { applyPlanToUser } from "../utils/groupPlanFlags.js";

const TARGET_EMAIL = "plipop@yopmail.com";

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing from environment. Aborting.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  const user = await User.findOne({ email: TARGET_EMAIL });
  if (!user) {
    console.error(`No user found with email ${TARGET_EMAIL}. Aborting.`);
    await mongoose.disconnect();
    process.exit(1);
  }
  if (user.userRole !== "schoolAdmin") {
    console.error(
      `User ${TARGET_EMAIL} has userRole=${user.userRole}; expected schoolAdmin. Aborting.`,
    );
    await mongoose.disconnect();
    process.exit(1);
  }

  // Pick the cheapest active School plan so we match what a real sign-up
  // would do; print the full list first so it's clear what was chosen.
  const schoolPlans = await Plan.find({
    planCategory: "school",
    status: "active",
  })
    .select("_id name planType priceMonthly limits featureFlags")
    .sort({ priceMonthly: 1 })
    .lean();

  if (schoolPlans.length === 0) {
    console.error("No active School plans found. Aborting.");
    await mongoose.disconnect();
    process.exit(1);
  }

  console.log(`Found ${schoolPlans.length} active School plan(s):`);
  for (const p of schoolPlans) {
    console.log(
      `  • ${p.name}  (${p.planType})  $${p.priceMonthly}/mo  maxTeachers=${p.limits?.maxTeachers}  maxStudents=${p.limits?.maxStudents}`,
    );
  }

  const chosen = schoolPlans[0];
  console.log(`\nChosen plan: ${chosen.name} (planType=${chosen.planType})`);

  // Upsert the Subscription — `userId` is unique on the schema, so find+save
  // reuses the existing doc if one exists (e.g. previously cancelled).
  let sub = await Subscription.findOne({ userId: user._id });
  if (sub) {
    console.log(`Existing subscription found (${sub._id}) — reviving to active.`);
    sub.planType = chosen._id;
    sub.status = "active";
    sub.frequency = "monthly";
    sub.currency = sub.currency || "USD";
    sub.cancelledAt = undefined;
    sub.usageResetAt = new Date();
    await sub.save();
  } else {
    console.log("No existing subscription — creating a fresh active one.");
    sub = await Subscription.create({
      userId: user._id,
      planType: chosen._id,
      currency: "USD",
      frequency: "monthly",
      status: "active",
      provider: "stripe",
      usageResetAt: new Date(),
    });
  }

  console.log("\nSubscription saved:");
  console.log(`  _id         : ${sub._id}`);
  console.log(`  userId      : ${sub.userId}`);
  console.log(`  planType    : ${sub.planType}  (${chosen.name})`);
  console.log(`  status      : ${sub.status}`);
  console.log(`  frequency   : ${sub.frequency}`);
  console.log(`  maxTeachers : ${chosen.limits?.maxTeachers ?? "unlimited (null)"}`);
  console.log(`  maxStudents : ${chosen.limits?.maxStudents ?? "unlimited (null)"}`);

  // Task 9: same code path the Stripe webhook takes for real subscriptions —
  // flips isGroup + isGroupAdmin on the SA user so group-teacher metering and
  // UI guards see consistent state whether we got here via seed or Stripe.
  const flipped = await applyPlanToUser(user._id, chosen);
  if (flipped) {
    console.log(
      `  isGroup / isGroupAdmin flipped on user ${flipped._id} (${flipped.email}).`,
    );
  }

  console.log("\nLog back in as plipop@yopmail.com — the Teachers page should now show");
  console.log(`a seat cap of ${chosen.limits?.maxTeachers ?? "∞"} and the Add Teacher button enabled.`);

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
