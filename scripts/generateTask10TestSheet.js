// One-shot: generate a 3-row Excel file exercising all three Task 10
// bulk-upload branches so the user can upload it via the Import Students
// dialog on the Students page:
//   1. Brand-new student email  → created + welcome email
//   2. Existing student email    → re-added to uploader's teacherIds ($addToSet)
//   3. Existing non-student email → skipped with clear reason
//
// Writes to the user's Downloads folder for easy drag-into-the-dialog.
//
// Usage: node scripts/generateTask10TestSheet.js

import XLSX from "xlsx";
import path from "path";
import os from "os";

const outPath = path.join(
  os.homedir(),
  "Downloads",
  "task10-test-students.xlsx",
);

const headers = [
  "firstName",
  "lastName",
  "email",
  "date_of_birth",
  "phone",
  "gender",
  "city",
];
const rows = [
  // 1. Brand-new student — should be created + emailed.
  [
    "NewTask10",
    "TestStudent",
    "new-task10-test@yopmail.com",
    "2010-01-15",
    "+1 555 0101",
    "female",
    "Austin",
  ],
  // 2. Existing student already on anita's roster — $addToSet is a no-op
  //    but should still count as "re-added" in the summary.
  [
    "Existing",
    "AlreadyOnRoster",
    "uraj4259@gmail.com",
    "2010-02-20",
    "+1 555 0202",
    "male",
    "Boston",
  ],
  // 3. Existing TEACHER account — must be skipped with the non-student reason.
  [
    "Teacher",
    "NotStudent",
    "anita2.appm@gmail.com",
    "2010-03-10",
    "+1 555 0303",
    "female",
    "Chicago",
  ],
];

const wsData = [headers, ...rows];
const ws = XLSX.utils.aoa_to_sheet(wsData);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, "Data");
XLSX.writeFile(wb, outPath);

console.log(`Wrote test sheet to:\n  ${outPath}`);
console.log("");
console.log("Upload it via Students page → Import Students → Via File tab.");
console.log("Expected summary: Created 1, re-added 1 existing student(s), skipped 1.");
