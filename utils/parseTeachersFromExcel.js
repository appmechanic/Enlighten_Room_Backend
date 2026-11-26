// utils/parseTeachersFromExcel.js
//
// Mirrors parseStudentsFromExcel's `pick` helper so column headers are matched
// case- and whitespace-insensitively (`First Name`, `firstName`, `first_name`,
// `FIRSTNAME` all resolve to the same cell). Per Task 5 spec: teachers
// generating these sheets shouldn't have to match our exact capitalisation.
import XLSX from "xlsx";

// Case- and separator-insensitive lookup. Strips spaces + underscores + dashes
// from both the row's header keys and the alias we're searching for, then does
// a lowercase compare. Returns "" when nothing matches so downstream `String(..)`
// conversions stay safe.
function pick(row, ...aliases) {
  const norm = (s) => String(s).toLowerCase().replace(/[\s_-]+/g, "");
  for (const alias of aliases) {
    const wanted = norm(alias);
    for (const key of Object.keys(row)) {
      if (norm(key) === wanted) return row[key];
    }
  }
  return "";
}

export function parseTeachersFromExcel(buffer) {
  const workbook = XLSX.read(buffer, { type: "buffer" });
  const sheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];

  const aoa = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    defval: "",
    blankrows: false,
  });

  if (!aoa.length) return [];

  // Header row must contain a "firstName"-ish + "email"-ish cell. Match is
  // case- and separator-insensitive so `First Name` / `first_name` all qualify.
  const headerNorm = (s) => String(s).trim().toLowerCase().replace(/[\s_-]+/g, "");
  const isHeaderRow = (row) => {
    const norms = row.map(headerNorm);
    return norms.includes("firstname") && norms.includes("email");
  };

  let headerRowIndex = aoa.findIndex(isHeaderRow);
  if (headerRowIndex === -1) {
    headerRowIndex = aoa.findIndex((row) =>
      row.some((cell) => String(cell).trim() !== "")
    );
  }
  if (headerRowIndex === -1) return [];

  const headerRow = aoa[headerRowIndex].map((h) => String(h).trim());
  const dataRows = aoa.slice(headerRowIndex + 1);

  const rows = dataRows
    .map((row) => {
      const obj = {};
      headerRow.forEach((key, idx) => {
        if (!key) return;
        obj[key] = row[idx];
      });
      const hasData = Object.values(obj).some((v) => String(v).trim() !== "");
      return hasData ? obj : null;
    })
    .filter(Boolean);

  return rows
    .map((row) => {
      const firstName = pick(row, "firstName", "firstname", "first name", "first_name");
      const lastName = pick(row, "lastName", "lastname", "last name", "last_name");
      const email = pick(row, "email", "emailaddress", "email address");
      const phone = pick(row, "phone", "phonenumber", "phone number", "mobile");
      const organization = pick(row, "organization", "organisation", "school");
      const gender = pick(row, "gender", "sex");

      if (!email || !firstName) return null;

      return {
        firstName: String(firstName).trim(),
        lastName: lastName ? String(lastName).trim() : "",
        email: String(email).trim(),
        phone: phone ? String(phone).trim() : "",
        organization: organization ? String(organization).trim() : "",
        gender: gender ? String(gender).trim() : "",
        userName: `${String(firstName).trim()}.${String(lastName).trim()}`.toLowerCase(),
      };
    })
    .filter(Boolean);
}
