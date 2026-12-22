// One-shot diagnostic for the Task 6 follow-up: Francis reports school
// admins can't reach the dashboard. Dolly asked us to verify the account
// was actually saved as a schoolAdmin with verified schoolVerification;
// if signup didn't match a RegisteredSchool, the account would be
// `userRole: "teacher"` and the Teachers sidebar item wouldn't render.
//
// Usage: node scripts/inspectSchoolAdminAccounts.js

import "dotenv/config";
import mongoose from "mongoose";
import User from "../models/user.js";

async function main() {
  const dbUrl = process.env.DB_URL;
  if (!dbUrl) {
    console.error("DB_URL missing from environment. Aborting.");
    process.exit(1);
  }
  await mongoose.connect(dbUrl);

  // PROJECT_STATUS.md names these two school admin accounts (Francis's +
  // the one Dolly created). Also catch anyone whose userRole == schoolAdmin.
  const knownEmails = ["plipop@yopmail.com", "info@enlightenroom.com"];
  const users = await User.find({
    $or: [
      { email: { $in: knownEmails } },
      { userRole: "schoolAdmin" },
    ],
  })
    .select(
      "_id email userName firstName lastName userRole role is_admin isAdmin schoolVerification schoolId createdAt",
    )
    .lean();

  console.log(`Matched ${users.length} user doc(s).`);
  for (const u of users) {
    console.log("—".repeat(80));
    console.log(`_id            : ${u._id}`);
    console.log(`email          : ${u.email}`);
    console.log(`userName       : ${u.userName || ""}`);
    console.log(`firstName      : ${u.firstName || ""}`);
    console.log(`lastName       : ${u.lastName || ""}`);
    console.log(`userRole       : ${u.userRole}`);
    console.log(`role           : ${u.role || "(legacy field unset)"}`);
    console.log(`is_admin       : ${u.is_admin}`);
    console.log(`isAdmin        : ${u.isAdmin}`);
    console.log(`schoolId       : ${u.schoolId || "(none)"}`);
    console.log(`schoolVerification:`);
    console.log(JSON.stringify(u.schoolVerification || {}, null, 2));
    console.log(`createdAt      : ${u.createdAt}`);
  }

  console.log("—".repeat(80));
  console.log("Expected for a working school admin:");
  console.log("  userRole                       : 'schoolAdmin'");
  console.log("  schoolVerification.status      : 'verified'");
  console.log("  role (sent in JWT after login) : 'schoolAdmin'  (NOT 'teacher')");

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
