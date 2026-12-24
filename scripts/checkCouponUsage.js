// One-shot: confirm the Coupon collection is empty (so dropping the model
// is a code-only cleanup, not a data loss). Also list Promotion docs so we
// know what's currently in use.
//
// Usage: node scripts/checkCouponUsage.js

import "dotenv/config";
import mongoose from "mongoose";

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing. Aborting.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  const couponCount = await mongoose.connection.db
    .collection("coupons")
    .countDocuments();
  const promotionCount = await mongoose.connection.db
    .collection("promotions")
    .countDocuments();
  const subsWithPromo = await mongoose.connection.db
    .collection("subscriptions")
    .countDocuments({ promoCode: { $exists: true, $nin: [null, ""] } });

  console.log(`Coupon collection: ${couponCount} doc(s)`);
  console.log(`Promotion collection: ${promotionCount} doc(s)`);
  console.log(`Subscription docs with promoCode set: ${subsWithPromo}`);
  console.log("");

  if (promotionCount > 0) {
    const promotions = await mongoose.connection.db
      .collection("promotions")
      .find({})
      .toArray();
    console.log("Promotions on prod:");
    for (const p of promotions) {
      console.log(
        `  ${(p.code || "").padEnd(20)} ${p.discount}%  status=${p.status}  ${p.startDate?.toISOString?.()?.slice(0, 10) || "—"} → ${p.endDate?.toISOString?.()?.slice(0, 10) || "—"}`,
      );
    }
  }

  if (couponCount > 0) {
    console.log("");
    console.log("⚠  Coupon collection is NOT empty — review before dropping the model:");
    const coupons = await mongoose.connection.db
      .collection("coupons")
      .find({})
      .limit(10)
      .toArray();
    for (const c of coupons) {
      console.log(`  ${c.code}  ${c.discountPercent}%  isActive=${c.isActive}`);
    }
  }

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
