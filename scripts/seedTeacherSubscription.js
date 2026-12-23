// Seeds an active individual-plan Subscription for a teacher test account so
// we can smoke-test paid flows (Create Assignment, Create Test, etc.) that
// are gated by requirePlanLimit / requireFeatureFlag middleware. Mirrors
// seedSchoolAdminSubscription.js for the SA side.
//
// Defaults to the test teacher (anita2.appm@gmail.com) and the cheapest
// active individual plan; override via env vars:
//   TARGET_EMAIL=foo@bar.com PLAN_TYPE=premium node scripts/seedTeacherSubscription.js
//
// Usage: node scripts/seedTeacherSubscription.js

import "dotenv/config";
import mongoose from "mongoose";
import User from "../models/user.js";
import Plan from "../models/PlanModel.js";
import Subscription from "../models/SubscriptionModel.js";
import Transaction from "../models/transactionModel.js";

const TARGET_EMAIL = process.env.TARGET_EMAIL || "anita2.appm@gmail.com";
const PLAN_TYPE_HINT = (process.env.PLAN_TYPE || "").trim().toLowerCase();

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

  const individualPlans = await Plan.find({
    planCategory: "individual",
    status: "active",
  })
    .select("_id name planType priceMonthly limits featureFlags")
    .sort({ priceMonthly: -1 }) // premium first → most permissive by default
    .lean();

  if (individualPlans.length === 0) {
    console.error("No active individual plans found. Aborting.");
    await mongoose.disconnect();
    process.exit(1);
  }

  console.log(`Found ${individualPlans.length} active individual plan(s):`);
  for (const p of individualPlans) {
    console.log(
      `  • ${p.name} (${p.planType}) $${p.priceMonthly}/mo  maxAiCalls=${p.limits?.maxAiCallsPerMonth}  maxStudents=${p.limits?.maxStudents}  aiFlag=${p.featureFlags?.aiClasswork} testFlag=${p.featureFlags?.test}`,
    );
  }

  // Pick plan: if PLAN_TYPE env hint is set, match on planType; else take the
  // most-permissive (first after priceMonthly desc sort → Premium).
  const chosen =
    (PLAN_TYPE_HINT &&
      individualPlans.find((p) => (p.planType || "").toLowerCase().includes(PLAN_TYPE_HINT))) ||
    individualPlans[0];

  console.log(`\nChosen plan: ${chosen.name} (planType=${chosen.planType})`);

  let sub = await Subscription.findOne({ userId: user._id });
  if (sub) {
    console.log(`Existing subscription (${sub._id}) — reviving to active.`);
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
  console.log(`  userId      : ${sub.userId}  (${user.email})`);
  console.log(`  planType    : ${sub.planType}  (${chosen.name})`);
  console.log(`  status      : ${sub.status}`);

  // Several frontend gates (Topbar subscription banner, Create Assignment
  // modal in ClassroomDetails.jsx + CreateClassroom.jsx) derive "is this
  // user subscribed?" from GET /billing/teacher/:id payment transactions
  // rather than the Subscription doc. Without a Transaction row that has a
  // future periodEnd, the gate still fires even though the Subscription is
  // active. Seed a Stripe-shaped transaction mirroring a monthly renewal
  // that started yesterday and expires in 30 days so the gate sees an
  // "active" period.
  const now = new Date();
  const periodStart = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const periodEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const existingTxn = await Transaction.findOne({
    teacherId: user._id,
    "stripe.eventId": `seed_${user._id}_renew`,
  });
  if (existingTxn) {
    existingTxn.stripe.periodStart = periodStart;
    existingTxn.stripe.periodEnd = periodEnd;
    existingTxn.stripe.planName = chosen.name;
    existingTxn.stripe.priceId = String(chosen._id);
    await existingTxn.save();
    console.log(`\nTransaction refreshed: periodEnd=${periodEnd.toISOString()}`);
  } else {
    const txn = await Transaction.create({
      teacherId: user._id,
      customerUserId: user._id,
      planType: "subscription",
      provider: "stripe",
      planId: chosen._id,
      amount: Math.round((chosen.priceMonthly || 0) * 100),
      currency: "usd",
      status: "paid",
      subscriptionStatus: "active",
      stripe: {
        customerEmail: user.email,
        invoiceId: `seed_inv_${user._id}`,
        eventId: `seed_${user._id}_renew`,
        planName: chosen.name,
        priceId: String(chosen._id),
        interval: "month",
        intervalCount: 1,
        periodStart,
        periodEnd,
      },
    });
    console.log(
      `\nTransaction created: _id=${txn._id}  periodEnd=${periodEnd.toISOString()}`,
    );
  }

  console.log(
    `\nNow log back in as ${TARGET_EMAIL} — Create Test / Create Assignment should be unlocked.`,
  );

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
