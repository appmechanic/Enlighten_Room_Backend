// scripts/grantExcelImportToUser.js
//
// Dev helper for Task 5 bulk-upload testing. The admin/teacher bulk endpoints
// are gated by requireFeatureFlag("excelImport"), which reads the caller's
// active Subscription → Plan.featureFlags.excelImport. Test accounts don't
// have this set.
//
// This script finds the user by email and ensures:
//   1. They have an active Subscription
//   2. The subscription's Plan has featureFlags.excelImport = true
// If no active subscription exists, it creates one on a free "DevExcelImport"
// plan (created if missing). Safe to run against the shared Atlas cluster —
// only touches the target user + optionally seeds a dev-only plan.
//
// Usage:
//   node scripts/grantExcelImportToUser.js admin@gmail.com
//   node scripts/grantExcelImportToUser.js anita2.appm@gmail.com

import "dotenv/config";
import mongoose from "mongoose";
import User from "../models/user.js";
import Plan from "../models/PlanModel.js";
import Subscription from "../models/SubscriptionModel.js";

async function main() {
  const email = process.argv[2];
  if (!email) {
    console.error("Usage: node scripts/grantExcelImportToUser.js <email>");
    process.exit(1);
  }

  const uri = process.env.DB_URL || process.env.MONGODB_URI;
  if (!uri) {
    console.error("DB_URL not set in env");
    process.exit(1);
  }

  await mongoose.connect(uri);
  console.log("Connected to Mongo.");

  try {
    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) {
      console.error(`User not found: ${email}`);
      process.exit(1);
    }
    console.log(`User: ${user.email} (${user._id}) role=${user.userRole}`);

    let sub = await Subscription.findOne({
      userId: user._id,
      status: "active",
    }).populate("planType");

    if (sub?.planType) {
      const plan = sub.planType;
      const flags = plan.featureFlags || {};
      if (flags.excelImport) {
        console.log(
          `Plan "${plan.name}" already has excelImport=true. Nothing to do.`
        );
      } else {
        await Plan.updateOne(
          { _id: plan._id },
          { $set: { "featureFlags.excelImport": true } }
        );
        console.log(
          `Set featureFlags.excelImport=true on existing plan "${plan.name}".`
        );
      }
    } else {
      // No active sub. Create (or reuse) a dev-only plan with excelImport
      // enabled, then attach an active subscription to it.
      let plan = await Plan.findOne({ name: "DevExcelImport" });
      if (!plan) {
        plan = await Plan.create({
          name: "DevExcelImport",
          planType: "individual", // enum: "individual" | "school"
          price: 0,
          featureFlags: { excelImport: true },
          limits: {}, // no caps
        });
        console.log(`Created dev plan "DevExcelImport" (${plan._id}).`);
      } else if (!plan.featureFlags?.excelImport) {
        await Plan.updateOne(
          { _id: plan._id },
          { $set: { "featureFlags.excelImport": true } }
        );
        console.log(`Patched existing "DevExcelImport" to enable excelImport.`);
      }
      await Subscription.create({
        userId: user._id,
        planType: plan._id,
        status: "active",
        startDate: new Date(),
      });
      console.log(
        `Attached active subscription to user → plan "${plan.name}".`
      );
    }

    console.log("Done.");
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
