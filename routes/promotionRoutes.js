import express from "express";
import {
  createPromotion,
  deletePromotion,
  getAllPromotions,
  getPromotionById,
  togglePromotionStatus,
  updatePromotion,
  validatePromotion,
} from "../controllers/promotionController.js";
import auth_admin from "../middleware/auth_admin.js";
import auth_key_header from "../middleware/auth_key_header.js";
import auth_token from "../middleware/auth_token.js";

const router = express.Router();

// Base: /admin/promotions
router.post("/", auth_key_header, auth_admin, createPromotion);
router.get("/", auth_key_header, auth_token, getAllPromotions);
// Task 11: server-authoritative validator for the checkout page's
// Apply button. Any logged-in user can call it; the verdict (ok /
// status / discountPercent) is the only thing the frontend trusts.
router.post("/validate", auth_key_header, auth_token, validatePromotion);
router.get("/:id", auth_key_header, auth_token, getPromotionById);
router.put("/:id", auth_key_header, auth_admin, updatePromotion);
router.delete("/:id", auth_key_header, auth_admin, deletePromotion);
router.patch("/:id/toggle", auth_key_header, auth_admin, togglePromotionStatus); // Toggle status: pause/activate

export default router;
