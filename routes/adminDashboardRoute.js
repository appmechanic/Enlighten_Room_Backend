// routes/adminDashboard.routes.js
import { Router } from "express";
import {
  bulkCreateTeachers,
  bulkCreateStudents,
  excelUploadMiddleware,
  getAdminDashboardMetrics,
} from "../controllers/adminDashboardController.js";
import {
  getStandardPrompts,
  getStandardPromptDefaultsHandler,
  upsertStandardPrompts,
} from "../controllers/standardPromptController.js";
import {
  getAiTokenUsage,
  getAiCallLogs,
  getAiCacheStats,
  getAiTokenUsageByTeacher,
} from "../controllers/aiTokenUsageController.js";
import {
  listTeachersWithLimits,
  resetTeacherUsage,
} from "../controllers/adminTeacherLimitsController.js";
import auth_admin from "../middleware/auth_admin.js";
import auth_key_header from "../middleware/auth_key_header.js";

const router = Router();

// POST /api/admin/teachers/bulk-upload
// Accepts: multipart/form-data (file) OR JSON with { excelUrl }
// Not plan-gated per Francis: admin bulk upload must work regardless of
// subscription state. (Previously required featureFlags.excelImport.)
router.post(
  "/teachers/bulk-upload",
  auth_admin,
  auth_key_header,
  excelUploadMiddleware,
  bulkCreateTeachers
);

// POST /api/admin/students/bulk-upload
// Same shape as the teacher bulk-upload. Not plan-gated per Francis.
// Excel columns:
//   firstName, lastName, email, date_of_birth (required)
//   phone, gender, age, city, country, language (optional)
//   parentEmail, teacherEmail (optional — resolved to references)
router.post(
  "/students/bulk-upload",
  auth_admin,
  auth_key_header,
  excelUploadMiddleware,
  bulkCreateStudents
);

// GET /api/admin/dashboard/metrics?start=2025-09-01&end=2025-09-26  (optional filters)
router.get("/dashboard", auth_admin, auth_key_header, getAdminDashboardMetrics);

// Standard AI prompts (admin only)
router.get(
  "/standard-prompts",
  auth_admin,
  auth_key_header,
  getStandardPrompts
);
// Read-only canonical defaults from config/standardPromptDefaults.js. Powers
// the "Reset to default" buttons in the admin UI — the React side no longer
// ships hardcoded copies of the canonical text.
router.get(
  "/standard-prompts/defaults",
  auth_admin,
  auth_key_header,
  getStandardPromptDefaultsHandler
);
router.put(
  "/standard-prompts",
  auth_admin,
  auth_key_header,
  upsertStandardPrompts
);

// Dev-stage token tracking. Returns per-(month, session) totals joined with
// teacher info for the AI Token Usage admin page.
router.get(
  "/ai-token-usage",
  auth_admin,
  auth_key_header,
  getAiTokenUsage
);

// Per-call audit log for the admin AI Call Logs page. Recent-first with
// tag/teacher/student/session filters.
router.get(
  "/ai-call-logs",
  auth_admin,
  auth_key_header,
  getAiCallLogs
);

// Cache hit-rate summary over the last N days (default 30). Powers the
// "Cache performance" card on the admin AI Token Usage page.
router.get(
  "/ai-cache-stats",
  auth_admin,
  auth_key_header,
  getAiCacheStats
);

// Per-teacher token rollup for one month. Joins teacher name + active plan
// name for cost visibility. Not gated — AI is capped by call count, not
// tokens, so this table shows spend without a per-teacher token quota.
router.get(
  "/ai-token-usage-by-teacher",
  auth_admin,
  auth_key_header,
  getAiTokenUsageByTeacher
);

// Admin subscription page: list teachers with their active plan + current-
// month usage. Per-teacher limit overrides were removed — admins edit
// Plan.limits directly via the Package Management page. Reset-usage still
// available to zero one teacher's counters mid-month.
router.get(
  "/teachers/limits",
  auth_admin,
  auth_key_header,
  listTeachersWithLimits
);
router.post(
  "/teachers/:id/reset-usage",
  auth_admin,
  auth_key_header,
  resetTeacherUsage
);

export default router;
