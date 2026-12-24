// Task 11 (Francis, 2026-12): single source of truth for whether a promo
// code applies right now. Called from THREE places so the frontend's
// "applied" badge, the Stripe payment path, and the PayPal payment path
// all agree on the verdict:
//   1. POST /api/promotions/validate  (frontend pre-check, authoritative)
//   2. Stripe createPaymentIntent     (server-side final check at charge time)
//   3. PayPal createPayPalOrder       (server-side final check at charge time)
//
// Replaces the earlier `Coupon`-collection reads that silently returned
// 0% discount because the admin UI only ever wrote to the `Promotion`
// collection — two disconnected models had to pick one. We kept Promotion
// (what admin + frontend already use); the Coupon model + its import are
// removed in the same commit cycle.

import Promotion from "../models/PromotionModel.js";

// Status codes the frontend branches on — kept short + stable because
// they ship as part of the API contract. Human-readable `message` is a
// convenience for toast/banner copy; the frontend can override it with
// i18n strings keyed off `status`.
const STATUS = {
  VALID: "valid",
  NOT_FOUND: "not_found",
  PAUSED: "paused",
  EXPIRED: "expired",
  NOT_YET_ACTIVE: "not_yet_active",
};

export async function validatePromotionCode(codeInput, { now } = {}) {
  const code = String(codeInput || "").trim().toUpperCase();
  if (!code) {
    return {
      ok: false,
      status: STATUS.NOT_FOUND,
      code: "",
      discountPercent: 0,
      message: "Discount code is required.",
    };
  }

  // Case-insensitive lookup — the Promotion schema doesn't enforce
  // uppercase (the Coupon one did), so we normalise here instead.
  const promo = await Promotion.findOne({
    code: { $regex: new RegExp(`^${escapeRegex(code)}$`, "i") },
  }).lean();

  if (!promo) {
    return {
      ok: false,
      status: STATUS.NOT_FOUND,
      code,
      discountPercent: 0,
      message: "Discount code not found.",
    };
  }

  if (String(promo.status || "").toLowerCase() === "paused") {
    return {
      ok: false,
      status: STATUS.PAUSED,
      code: promo.code,
      discountPercent: Number(promo.discount) || 0,
      message: "This discount code is paused by the admin.",
    };
  }

  const current = now instanceof Date ? now : new Date();
  if (promo.startDate && current < new Date(promo.startDate)) {
    return {
      ok: false,
      status: STATUS.NOT_YET_ACTIVE,
      code: promo.code,
      discountPercent: Number(promo.discount) || 0,
      message: `This discount code is not active yet. Starts on ${new Date(promo.startDate).toISOString().slice(0, 10)}.`,
    };
  }
  if (promo.endDate && current > new Date(promo.endDate)) {
    return {
      ok: false,
      status: STATUS.EXPIRED,
      code: promo.code,
      discountPercent: Number(promo.discount) || 0,
      message: `This discount code expired on ${new Date(promo.endDate).toISOString().slice(0, 10)}.`,
    };
  }

  return {
    ok: true,
    status: STATUS.VALID,
    code: promo.code,
    discountPercent: Number(promo.discount) || 0,
    message: `${Number(promo.discount) || 0}% off applied.`,
  };
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export { STATUS };
