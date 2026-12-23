// Task 9 (Francis, 2026-12): single source of truth for flipping
// `isGroup` + `isGroupAdmin` on a User when they subscribe to (or
// are created under) a School plan.
//
// Design:
//   - SA subscribes to a School plan           → isGroup: true, isGroupAdmin: true
//   - SA adds a teacher (one-by-one / Excel)   → isGroup: true, isGroupAdmin: false
//   - Anything else                            → no change (we never auto-unset,
//     so a downgraded SA keeps the flag history; cancel-path cleanup is out of
//     scope for this task).
//
// The actual School-plan detection is centralised here too: a plan counts
// as "school" when planCategory === "school". No name/planType string
// matches — those drift when plans are renamed.

import mongoose from "mongoose";
import User from "../models/user.js";
import Plan from "../models/PlanModel.js";

export function planIsGroup(plan) {
  return !!(plan && plan.planCategory === "school");
}

// Idempotent patcher for the SA path. Pass either an already-resolved Plan
// doc or a Plan _id; we lazy-load the Plan only when needed. Returns the
// updated user (or null if userId didn't resolve).
export async function applyPlanToUser(userId, planOrId) {
  if (!userId) return null;
  const plan =
    planOrId && typeof planOrId === "object" && planOrId.planCategory !== undefined
      ? planOrId
      : await Plan.findById(planOrId).select("planCategory").lean();
  if (!planIsGroup(plan)) return null;
  return User.findByIdAndUpdate(
    userId,
    { $set: { isGroup: true, isGroupAdmin: true } },
    { new: true },
  );
}

// Patcher for the "teacher added under an SA's roster" path. The teacher
// never becomes an admin — isGroupAdmin stays false. Takes an existing
// doc OR id; returns the updated user. Safe to call on docs that already
// have isGroup=true.
export async function markUserAsGroupTeacher(userId) {
  if (!userId) return null;
  return User.findByIdAndUpdate(
    userId,
    { $set: { isGroup: true, isGroupAdmin: false } },
    { new: true },
  );
}
