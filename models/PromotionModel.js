import mongoose from "mongoose";

const promotionSchema = new mongoose.Schema(
  {
    code: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    discount: {
      type: Number,
      required: true,
      min: 0,
    },
    status: {
      type: String,
      enum: ["active", "paused"],
      default: "active",
    },
    startDate:{
      type:Date
    },
    endDate:{
      type:Date
    },
    // Task 11 follow-up: per-code redemption counter. Incremented on each
    // successful charge where the code was applied (Stripe + PayPal paths
    // + 100%-free short-circuit). Default 0 so existing docs read as "not
    // yet used" without a backfill. Surfaced on the admin Promotions UI
    // as a Used column + aggregated into the stats cards at the top.
    usedCount: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  { timestamps: true }
);

const Promotion = mongoose.model("Promotion", promotionSchema);
export default Promotion;
