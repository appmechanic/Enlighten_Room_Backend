// One-shot: reset a school-admin account's password so we can log in and
// smoke-test the SA routing fix end-to-end. Password + target email are
// read from the environment (or CLI args) — never hard-coded in the repo.
// Password goes through the Mongoose pre-save hook so bcrypt hashing
// matches the normal signup path.
//
// Usage:
//   SA_EMAIL=plipop@yopmail.com SA_PASSWORD='choose-one' \
//     node scripts/resetSchoolAdminPassword.js
//
//   or:
//   node scripts/resetSchoolAdminPassword.js <email> <password>

import "dotenv/config";
import mongoose from "mongoose";
import User from "../models/user.js";

const TARGET_EMAIL = process.env.SA_EMAIL || process.argv[2] || "";
const NEW_PASSWORD = process.env.SA_PASSWORD || process.argv[3] || "";

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing from environment. Aborting.");
    process.exit(1);
  }
  if (!TARGET_EMAIL || !NEW_PASSWORD) {
    console.error(
      "Both email and password required. Set SA_EMAIL + SA_PASSWORD env vars, or pass as CLI args.",
    );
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
  console.log("Password reset.");
  console.log(`  email/username : ${user.email}  (or username: ${user.userName})`);
  console.log(`  password       : (the value you passed in — not echoed)`);
  console.log("");
  console.log("Go to https://enlightenroom.com/login");

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
