// scripts/generateBulkUploadSamples.js
//
// Task 5 — one-off generator that writes the four "Download sample file"
// XLSX templates to public/samples/. Each file has two sheets:
//
//   • "Data"         — header row + ONE example data row
//   • "Instructions" — required vs optional field explanations
//
// The four sample files mirror the four bulk-upload dialogs:
//   - teachers-admin.xlsx          (Super Admin → All Teachers)
//   - teachers-schooladmin.xlsx    (School Admin → Teachers)
//   - students-admin.xlsx          (Super Admin → All Students)
//   - students-teacher.xlsx        (Teacher → Students)
//
// Headers are matched case- and separator-insensitively by the backend
// parsers (parseTeachersFromExcel + parseStudentsFromExcel), so the exact
// capitalisation here is cosmetic. We use camelCase to match the UI
// documentation.
//
// Run: node scripts/generateBulkUploadSamples.js

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import XLSX from "xlsx";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, "..", "public", "samples");

fs.mkdirSync(OUT_DIR, { recursive: true });

// ---------- shared helpers ----------
function buildWorkbook({ headers, exampleRow, instructionRows }) {
  const wb = XLSX.utils.book_new();

  // Data sheet — header row + one example row.
  const dataAoa = [headers, exampleRow];
  const dataSheet = XLSX.utils.aoa_to_sheet(dataAoa);
  // Autosize columns to the max string width in each column so the
  // template is pleasant to read when opened.
  dataSheet["!cols"] = headers.map((_, i) => {
    const maxLen = Math.max(
      String(headers[i] ?? "").length,
      String(exampleRow[i] ?? "").length
    );
    return { wch: Math.min(Math.max(maxLen + 2, 12), 32) };
  });
  XLSX.utils.book_append_sheet(wb, dataSheet, "Data");

  // Instructions sheet — a 2-col readability-first table (no deep styling,
  // since xlsx community build doesn't ship cell styles).
  const instructionsAoa = [["Column", "Notes"], ...instructionRows];
  const instructionsSheet = XLSX.utils.aoa_to_sheet(instructionsAoa);
  instructionsSheet["!cols"] = [{ wch: 20 }, { wch: 64 }];
  XLSX.utils.book_append_sheet(wb, instructionsSheet, "Instructions");

  return wb;
}

function writeWorkbook(wb, filename) {
  const outPath = path.join(OUT_DIR, filename);
  XLSX.writeFile(wb, outPath);
  console.log(`  ✓ ${filename}`);
}

// ---------- 1. teachers-admin.xlsx (Super Admin) ----------
{
  const headers = [
    "firstName",
    "lastName",
    "email",
    "phone",
    "gender",
    "organization",
  ];
  const exampleRow = [
    "Jane",
    "Doe",
    "jane.doe@example.com",
    "+1 555 123 4567",
    "female",
    "Enlighten Academy",
  ];
  const instructionRows = [
    ["firstName", "REQUIRED. Teacher's first name."],
    ["email", "REQUIRED. Must be unique — rows with existing emails are skipped."],
    ["lastName", "Optional."],
    ["phone", "Optional."],
    ["gender", "Optional (male / female / other)."],
    ["organization", "Optional. Free-text org / school name the teacher belongs to."],
    [
      "Notes",
      "Headers are case-insensitive (First Name, firstname, FIRSTNAME all work). A random password is generated per row and emailed to the teacher.",
    ],
  ];
  writeWorkbook(
    buildWorkbook({ headers, exampleRow, instructionRows }),
    "teachers-admin.xlsx"
  );
}

// ---------- 2. teachers-schooladmin.xlsx (School Admin) ----------
{
  // Task 9 (Francis, 2026-12): the `school` column is back. Group admins
  // can roster teachers from different schools / learning centres under
  // one group plan, so every row carries its own org label. Parser accepts
  // `school`, `organization`, or `organisation` as the header name.
  const headers = ["firstName", "lastName", "email", "phone", "gender", "school"];
  const exampleRow = [
    "Jane",
    "Doe",
    "jane.doe@example.com",
    "+1 555 123 4567",
    "female",
    "Lincoln High School",
  ];
  const instructionRows = [
    ["firstName", "REQUIRED. Teacher's first name."],
    ["email", "REQUIRED. Must be unique — rows with existing emails are skipped."],
    ["lastName", "Optional."],
    ["phone", "Optional."],
    ["gender", "Optional (male / female / other)."],
    [
      "school",
      "Optional. School / learning centre / organisation this teacher belongs to. Shown on the Teachers page.",
    ],
    [
      "Notes",
      "Teachers added here are grouped under your plan. Headers are case-insensitive. Rows beyond your seat limit are skipped with a 'Seat limit reached' note. Duplicate emails (yours or another organisation's) are rejected — the teacher must use a different email.",
    ],
  ];
  writeWorkbook(
    buildWorkbook({ headers, exampleRow, instructionRows }),
    "teachers-schooladmin.xlsx"
  );
}

// ---------- 3. students-admin.xlsx (Super Admin) ----------
{
  const headers = [
    "firstName",
    "lastName",
    "email",
    "date_of_birth",
    "phone",
    "gender",
    "age",
    "city",
    "country",
    "language",
    "parentEmail",
    "teacherEmail",
  ];
  const exampleRow = [
    "Alex",
    "Smith",
    "alex.smith@example.com",
    "2012-05-14",
    "+1 555 987 6543",
    "male",
    12,
    "San Francisco",
    "USA",
    "English",
    "parent.smith@example.com",
    "jane.doe@example.com",
  ];
  const instructionRows = [
    ["firstName", "REQUIRED. Student's first name."],
    ["lastName", "REQUIRED. Student's last name."],
    ["email", "REQUIRED. Must be unique — rows with existing emails are skipped."],
    [
      "date_of_birth",
      "REQUIRED. YYYY-MM-DD preferred. Excel date cells are also accepted.",
    ],
    ["phone", "Optional."],
    ["gender", "Optional (male / female / other)."],
    ["age", "Optional (positive integer). Can be left blank — derived at use time."],
    ["city", "Optional."],
    ["country", "Optional."],
    ["language", "Optional (e.g. English, Spanish, Hindi)."],
    [
      "parentEmail",
      "Optional. If the parent account already exists, the student is auto-linked. If the email doesn't exist, the row is skipped.",
    ],
    [
      "teacherEmail",
      "Optional. If the teacher account already exists, the student is auto-linked. If the email doesn't exist, the row is skipped.",
    ],
    [
      "Notes",
      "Headers are case-insensitive. A random password is generated per row and emailed to the student along with their username.",
    ],
  ];
  writeWorkbook(
    buildWorkbook({ headers, exampleRow, instructionRows }),
    "students-admin.xlsx"
  );
}

// ---------- 4. students-teacher.xlsx (Teacher) ----------
{
  // No `teacherEmail` column: the uploading teacher IS the owner, assigned
  // automatically via `referedBy` server-side.
  const headers = [
    "firstName",
    "lastName",
    "email",
    "date_of_birth",
    "phone",
    "gender",
    "age",
    "city",
    "country",
    "language",
    "parentEmail",
  ];
  const exampleRow = [
    "Alex",
    "Smith",
    "alex.smith@example.com",
    "2012-05-14",
    "+1 555 987 6543",
    "male",
    12,
    "San Francisco",
    "USA",
    "English",
    "parent.smith@example.com",
  ];
  const instructionRows = [
    ["firstName", "REQUIRED. Student's first name."],
    ["lastName", "REQUIRED. Student's last name."],
    ["email", "REQUIRED. Must be unique — rows with existing emails are skipped."],
    [
      "date_of_birth",
      "REQUIRED. YYYY-MM-DD preferred. Excel date cells are also accepted.",
    ],
    ["phone", "Optional."],
    ["gender", "Optional (male / female / other)."],
    ["age", "Optional (positive integer)."],
    ["city", "Optional."],
    ["country", "Optional."],
    ["language", "Optional (e.g. English, Spanish, Hindi)."],
    [
      "parentEmail",
      "Optional. If the parent account already exists, the student is auto-linked. If the email doesn't exist, the row is skipped.",
    ],
    [
      "Notes",
      "Students added here are automatically attached to YOU as their teacher. A random password is generated per row and emailed to the student.",
    ],
  ];
  writeWorkbook(
    buildWorkbook({ headers, exampleRow, instructionRows }),
    "students-teacher.xlsx"
  );
}

console.log(`\nDone. Wrote 4 files to ${OUT_DIR}`);
