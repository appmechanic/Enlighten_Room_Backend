// One-shot: create a fresh teacher account with known credentials and
// NO existing subscription, so the /subscriptions → /checkout → Apply
// coupon flow can be exercised end-to-end without bumping into a
// "You already have an active plan" branch.
//
// Password goes through the User pre-save hook so bcrypt matches the
// normal signup path (matches the Task 10 double-hash fix).
//
// Usage: node scripts/seedFreshTeacher.js

import "dotenv/config";
import mongoose from "mongoose";
import User from "../models/user.js";

const TARGET_EMAIL = "test-coupon@yopmail.com";
const TARGET_PASSWORD = "CouponTest@123";

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing. Aborting.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  let user = await User.findOne({ email: TARGET_EMAIL });
  if (user) {
    console.log(`User already exists (${user._id}) — refreshing password.`);
    user.password = TARGET_PASSWORD;
    user.is_active = true;
    user.is_verified = true;
    await user.save();
  } else {
    user = new User({
      firstName: "Test",
      lastName: "CouponTester",
      email: TARGET_EMAIL,
      userName: "test.coupontester",
      userRole: "teacher",
      is_active: true,
      is_verified: true,
      password: TARGET_PASSWORD,
    });
    await user.save();
    console.log(`Created teacher ${user._id}`);
  }

  console.log("");
  console.log("Log in on https://enlightenroom.com/login with:");
  console.log(`  email    : ${TARGET_EMAIL}`);
  console.log(`  password : ${TARGET_PASSWORD}`);
  console.log("");
  console.log("Then: /subscriptions → pick Basic Plan → Checkout → test the 4 coupons.");

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
