// Seed 4 test promotions exercising every branch of the Task 11
// server-side validator + frontend status rendering.
//
//   TASK11_VALID        active now, within window         → valid
//   TASK11_PAUSED       active window but status=paused   → paused
//   TASK11_EXPIRED      endDate in the past               → expired
//   TASK11_FUTURE       startDate in the future           → not_yet_active
//
// Idempotent — upserts by code so re-runs just refresh the dates.
//
// Usage: node scripts/seedTask11TestPromotions.js

import "dotenv/config";
import mongoose from "mongoose";
import Promotion from "../models/PromotionModel.js";

const now = new Date();
const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
const nextMonth = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
const lastMonth = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
const lastWeek = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

const seeds = [
  {
    code: "TASK11_VALID",
    discount: 15,
    status: "active",
    startDate: yesterday,
    endDate: nextMonth,
  },
  {
    code: "TASK11_PAUSED",
    discount: 20,
    status: "paused",
    startDate: yesterday,
    endDate: nextMonth,
  },
  {
    code: "TASK11_EXPIRED",
    discount: 25,
    status: "active",
    startDate: lastMonth,
    endDate: lastWeek,
  },
  {
    code: "TASK11_FUTURE",
    discount: 30,
    status: "active",
    startDate: tomorrow,
    endDate: nextMonth,
  },
];

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing. Aborting.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  for (const seed of seeds) {
    const doc = await Promotion.findOneAndUpdate(
      { code: seed.code },
      { $set: seed },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );
    console.log(
      `  ${doc.code.padEnd(18)} ${doc.discount}%  status=${doc.status}  ${doc.startDate.toISOString().slice(0, 10)} → ${doc.endDate.toISOString().slice(0, 10)}`,
    );
  }

  console.log("");
  console.log("Test these on enlightenroom.com/checkout as any logged-in teacher:");
  console.log("  TASK11_VALID     → applied, 15% off, final price matches on Stripe/PayPal");
  console.log("  TASK11_PAUSED    → error: 'This discount code is paused.'");
  console.log("  TASK11_EXPIRED   → error: 'This discount code has expired.'");
  console.log("  TASK11_FUTURE    → error: 'This discount code is not active yet.'");

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
