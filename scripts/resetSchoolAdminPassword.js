// One-shot: reset the test school-admin account's password so we can log
// in and verify the Task 6 school-admin routing fix end-to-end. Targets
// the disposable `plipop@yopmail.com` account (yopmail = public inbox,
// no real user would be locked out). Password assignment goes through
// the Mongoose pre-save hook so bcrypt hashing matches the normal path.
//
// Usage: node scripts/resetSchoolAdminPassword.js

import "dotenv/config";
import mongoose from "mongoose";
import User from "../models/user.js";

const TARGET_EMAIL = "plipop@yopmail.com";
const NEW_PASSWORD = "SchoolAdmin@123";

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

  console.log("Before reset:");
  console.log(`  email      : ${user.email}`);
  console.log(`  userName   : ${user.userName}`);
  console.log(`  userRole   : ${user.userRole}`);
  console.log(`  verification: ${user.schoolVerification?.status}`);

  user.password = NEW_PASSWORD;
  await user.save();

  console.log("");
  console.log("Password reset — log in with:");
  console.log(`  email/username : ${user.email}  (or username: ${user.userName})`);
  console.log(`  password       : ${NEW_PASSWORD}`);
  console.log("");
  console.log("Go to https://enlightenroom.com/login");

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
