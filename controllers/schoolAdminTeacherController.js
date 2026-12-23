// SchoolAdmin-facing teacher management. Mirrors the admin bulk-upload flow
// (adminDashboardController.bulkCreateTeachers) but scoped to the school
// admin's own school and capped at their Subscription → Plan.limits.maxTeachers.
//
// Auth guarantees: routes go through auth_token + requireSchoolAdmin, so
// req.user.userRole === "schoolAdmin" and schoolVerification.status
// === "verified" (with a matchedSchoolId) by the time these handlers run.

import bcrypt from "bcrypt";
import axios from "axios";
import User from "../models/user.js";
import Subscription from "../models/SubscriptionModel.js";
import { parseTeachersFromExcel } from "../utils/parseTeachersFromExcel.js";
import { generateStrongPassword } from "../utils/passwordGenerator.js";
import { sendTeacherWelcomeEmail } from "../utils/emailService.js";

// Task 9 (Francis, 2026-12): classify why a given email is unavailable so
// the SA sees an actionable message, not a generic "already exists". Three
// buckets Francis spelled out:
//   • Already in another SA's roster  → tell the SA the email belongs to
//     another organisation.
//   • Has an active individual subscription  → tell the SA the teacher
//     needs a separate email because the individual subscription would
//     collide with the group plan's per-teacher metering.
//   • Anything else (orphan user, student, parent, same-SA re-add) →
//     the generic "already exists" message.
// Returns null when the email is free to use.
async function classifyEmailConflict(normalizedEmail, currentSchoolAdminId) {
  const existing = await User.findOne({ email: normalizedEmail })
    .select("_id userRole schoolAdminId schoolId")
    .lean();
  if (!existing) return null;
  if (
    existing.schoolAdminId &&
    String(existing.schoolAdminId) !== String(currentSchoolAdminId)
  ) {
    return {
      status: 409,
      code: "EMAIL_IN_OTHER_ORG",
      message:
        "This email is already rostered under another school / organisation. Ask the teacher to sign up with a different email, then add that one.",
    };
  }
  const hasIndividualSub = await Subscription.findOne({
    userId: existing._id,
    status: "active",
  })
    .populate({ path: "planType", select: "planCategory" })
    .lean();
  if (hasIndividualSub && hasIndividualSub.planType?.planCategory === "individual") {
    return {
      status: 409,
      code: "EMAIL_HAS_INDIVIDUAL_SUBSCRIPTION",
      message:
        "This email belongs to a teacher with an active individual subscription. They must use a different email to join your group plan.",
    };
  }
  return {
    status: 409,
    code: "EMAIL_EXISTS",
    message: "A user with this email already exists.",
  };
}

// Middleware: reject anyone who isn't an approved schoolAdmin. Also loads the
// remaining seat count onto req.schoolContext so handlers don't re-query.
export const requireSchoolAdmin = async (req, res, next) => {
  const user = req.user;
  if (!user || user.userRole !== "schoolAdmin") {
    return res
      .status(403)
      .json({ message: "Access denied. School admins only." });
  }
  const schoolId = user.schoolVerification?.matchedSchoolId || null;
  if (!schoolId || user.schoolVerification?.status !== "verified") {
    return res.status(403).json({
      message:
        "Your school admin account is not yet verified. Contact support.",
    });
  }
  req.schoolContext = { schoolId, schoolAdminId: user._id };
  next();
};

// Look up the schoolAdmin's active plan and return `maxTeachers`, or Infinity
// when unlimited / no active plan. Missing plan → 0 (so the SA can't add
// teachers without a subscription; safer than silently uncapped).
async function getSeatLimit(schoolAdminId) {
  const sub = await Subscription.findOne({
    userId: schoolAdminId,
    status: "active",
  })
    .populate({ path: "planType", select: "limits name planType" })
    .lean();
  const cap = sub?.planType?.limits?.maxTeachers;
  if (cap == null) {
    // No plan attached → treat as zero seats; the SA must subscribe before
    // adding teachers. If they have an active sub but its plan has null
    // maxTeachers, that legitimately means unlimited.
    return { limit: sub ? Infinity : 0, plan: sub?.planType || null };
  }
  return { limit: Number(cap), plan: sub?.planType || null };
}

async function countSchoolTeachers(schoolId) {
  return User.countDocuments({ userRole: "teacher", schoolId });
}

// GET /api/school-admin/teachers
// Returns the list of teachers belonging to this school PLUS the current
// seat headroom so the UI can render "X / Y seats used" without a second call.
export const listSchoolTeachers = async (req, res) => {
  try {
    const { schoolId, schoolAdminId } = req.schoolContext;
    const [teachers, { limit, plan }] = await Promise.all([
      User.find({ userRole: "teacher", schoolId })
        .select(
          "firstName lastName email phone organization gender createdAt is_active"
        )
        .sort({ createdAt: -1 })
        .lean(),
      getSeatLimit(schoolAdminId),
    ]);
    return res.status(200).json({
      success: true,
      data: {
        teachers,
        seats: {
          used: teachers.length,
          limit: Number.isFinite(limit) ? limit : null,
          plan: plan
            ? { _id: String(plan._id), name: plan.name, planType: plan.planType }
            : null,
        },
      },
    });
  } catch (err) {
    console.error("listSchoolTeachers error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/school-admin/teachers
// Creates a single teacher, tagged with schoolId + schoolAdminId. Rejects
// (409) on duplicate email and (402/LIMIT_REACHED) when the seat cap is
// already hit — matches the requireUsageBudget middleware's shape so the
// UI can reuse its quota-hit modal.
export const createSchoolTeacher = async (req, res) => {
  try {
    const { schoolId, schoolAdminId } = req.schoolContext;
    const { firstName, lastName, email, phone, gender, organization } =
      req.body || {};
    if (!firstName || !email) {
      return res
        .status(400)
        .json({ success: false, message: "firstName and email are required" });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const conflict = await classifyEmailConflict(normalizedEmail, schoolAdminId);
    if (conflict) {
      return res.status(conflict.status).json({
        success: false,
        error: conflict.code,
        message: conflict.message,
      });
    }

    const [{ limit }, used] = await Promise.all([
      getSeatLimit(schoolAdminId),
      countSchoolTeachers(schoolId),
    ]);
    if (used >= limit) {
      return res.status(402).json({
        success: false,
        error: "LIMIT_REACHED",
        category: "teachers",
        used,
        limit: Number.isFinite(limit) ? limit : null,
        message:
          "You've reached the teacher seat limit for your current plan.",
      });
    }

    const plainPassword = generateStrongPassword(10);
    const fn = String(firstName).trim();
    const ln = lastName ? String(lastName).trim() : "";

    // Pass the plain password — User's `pre("save")` hook bcrypts it.
    // We used to also bcrypt.hash() it here, which meant the stored
    // value was bcrypt(bcrypt(plainPassword)) and the welcome-email
    // credentials silently failed at login. The bulk-upload path uses
    // User.insertMany() which bypasses the hook, so it (correctly)
    // pre-hashes — don't align the two until the bulk path stops
    // using insertMany().
    const teacher = await User.create({
      firstName: fn,
      lastName: ln,
      email: normalizedEmail,
      phone: phone ? String(phone).trim() : "",
      organization: organization ? String(organization).trim() : "",
      gender: gender ? String(gender).trim() : undefined,
      userRole: "teacher",
      userName: `${fn}.${ln}`.toLowerCase(),
      is_active: true,
      is_verified: true,
      password: plainPassword,
      schoolId,
      schoolAdminId,
      referedBy: schoolAdminId,
      // Task 9: teachers added under an SA's roster inherit the group flag
      // so per-teacher usage metering can route them to the SA's plan
      // limits. Never isGroupAdmin — that stays SA-only.
      isGroup: true,
      isGroupAdmin: false,
    });

    sendTeacherWelcomeEmail({
      email: teacher.email,
      name: teacher.firstName,
      password: plainPassword,
    }).catch((e) =>
      console.error("welcome email failed:", teacher.email, e?.message)
    );

    const created = teacher.toObject();
    delete created.password;
    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    console.error("createSchoolTeacher error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/school-admin/teachers/bulk-upload
// Accepts multipart/form-data (Excel file under "file") OR JSON { excelUrl }.
// The parser mirrors the admin route so a school admin can use the same
// template. Rows that would exceed the seat cap are truncated (with a note in
// the response) rather than partially inserted — never leave the SA in a
// half-imported state.
export const bulkCreateSchoolTeachers = async (req, res) => {
  try {
    const { schoolId, schoolAdminId } = req.schoolContext;

    let buffer;
    let excelUrl = req.body?.excelUrl;
    if (req.file) {
      buffer = req.file.buffer;
    } else if (excelUrl) {
      if (excelUrl.includes("docs.google.com/spreadsheets")) {
        const match = excelUrl.match(/\/d\/([a-zA-Z0-9-_]+)/);
        if (match && match[1]) {
          excelUrl = `https://docs.google.com/spreadsheets/d/${match[1]}/export?format=xlsx`;
        }
      }
      const response = await axios.get(excelUrl, {
        responseType: "arraybuffer",
      });
      buffer = Buffer.from(response.data);
    } else {
      return res.status(400).json({
        success: false,
        message: "Please upload an Excel file OR provide excelUrl.",
      });
    }

    const parsedTeachers = parseTeachersFromExcel(buffer);
    if (!parsedTeachers.length) {
      return res.status(400).json({
        success: false,
        message: "No valid teacher rows found in the Excel file.",
      });
    }

    const [{ limit }, used] = await Promise.all([
      getSeatLimit(schoolAdminId),
      countSchoolTeachers(schoolId),
    ]);
    const remaining = Number.isFinite(limit) ? Math.max(limit - used, 0) : Infinity;
    if (remaining === 0) {
      return res.status(402).json({
        success: false,
        error: "LIMIT_REACHED",
        category: "teachers",
        used,
        limit,
        message:
          "You've reached the teacher seat limit for your current plan.",
      });
    }

    // Per-row outcome mirrors bulkCreateStudents so the UI's shared
    // <BulkUploadResult /> can render it. `truncated` rows show up in
    // `skipped[]` with reason="Seat limit reached" instead of being tracked
    // separately — gives the SA a single list to reconcile.
    const results = { created: [], skipped: [] };
    const docsToInsert = [];
    const emailsToSend = [];

    for (const t of parsedTeachers) {
      const normalizedEmail = String(t.email).trim().toLowerCase();
      if (docsToInsert.length >= remaining) {
        results.skipped.push({
          email: normalizedEmail,
          reason: "Seat limit reached",
        });
        continue;
      }
      // Task 9: use the same classifier the single-create path uses so
      // the bulk-upload summary shows the same actionable reasons.
      const conflict = await classifyEmailConflict(normalizedEmail, schoolAdminId);
      if (conflict) {
        results.skipped.push({
          email: normalizedEmail,
          reason:
            conflict.code === "EMAIL_IN_OTHER_ORG"
              ? "Already in another organisation"
              : conflict.code === "EMAIL_HAS_INDIVIDUAL_SUBSCRIPTION"
              ? "Has an individual subscription"
              : "Email exists",
        });
        continue;
      }
      const plainPassword = generateStrongPassword(10);
      const passwordHash = await bcrypt.hash(plainPassword, 10);
      docsToInsert.push({
        firstName: t.firstName,
        lastName: t.lastName,
        email: normalizedEmail,
        phone: t.phone,
        organization: t.organization,
        gender: t.gender || undefined,
        userRole: "teacher",
        userName: t.userName,
        is_active: true,
        is_verified: true,
        password: passwordHash,
        schoolId,
        schoolAdminId,
        referedBy: schoolAdminId,
        // Task 9: same group-teacher flag as the one-by-one path.
        isGroup: true,
        isGroupAdmin: false,
      });
      emailsToSend.push({
        email: normalizedEmail,
        name: t.firstName,
        password: plainPassword,
      });
    }

    if (!docsToInsert.length) {
      return res.status(200).json({
        success: true,
        message:
          "No new teachers were created — all emails already exist or seat cap reached.",
        totalCreated: 0,
        totalSkipped: results.skipped.length,
        results,
        seats: {
          used,
          limit: Number.isFinite(limit) ? limit : null,
        },
      });
    }

    const inserted = await User.insertMany(docsToInsert);
    inserted.forEach((doc) => {
      results.created.push({ email: doc.email, _id: doc._id });
    });

    emailsToSend.forEach((info, index) => {
      const delay = index * 5000;
      setTimeout(async () => {
        try {
          await sendTeacherWelcomeEmail(info);
        } catch (err) {
          console.error("welcome email failed:", info.email, err.message);
        }
      }, delay);
    });

    return res.status(201).json({
      success: true,
      message: `Processed ${parsedTeachers.length} rows. Created ${results.created.length}, skipped ${results.skipped.length}.`,
      totalCreated: results.created.length,
      totalSkipped: results.skipped.length,
      results,
      seats: {
        used: used + results.created.length,
        limit: Number.isFinite(limit) ? limit : null,
      },
    });
  } catch (err) {
    console.error("bulkCreateSchoolTeachers error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to process teacher Excel file.",
      details: err.message,
    });
  }
};
