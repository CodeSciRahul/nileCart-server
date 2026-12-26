import mongoose from "mongoose";

const sellerLedgerEntrySchema = new mongoose.Schema(
  {
    seller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Seller",
      required: true,
      index: true,
    },
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      index: true,
    },
    shipment: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shipment",
    },
    type: {
      type: String,
      enum: ["shipment_earning", "return_clawback", "manual_adjustment"],
      required: true,
    },
    paymentMethod: {
      type: String,
      enum: ["cod", "card"],
    },
    codSettled: {
      type: Boolean,
      default: true,
    },
    grossAmount: {
      type: Number,
      default: 0,
    },
    couponDeduction: {
      type: Number,
      default: 0,
    },
    commissionRate: {
      type: Number,
      default: 0,
    },
    commissionAmount: {
      type: Number,
      default: 0,
    },
    /** Positive = owed to seller, negative = clawback/deduction */
    netAmount: {
      type: Number,
      required: true,
    },
    currency: {
      type: String,
      default: "UGX",
      trim: true,
    },
    status: {
      type: String,
      enum: ["pending_hold", "available", "locked", "paid", "reversed"],
      default: "pending_hold",
      index: true,
    },
    availableAt: {
      type: Date,
      default: Date.now,
    },
    payout: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Payout",
      index: true,
    },
    note: {
      type: String,
      trim: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
  },
  { timestamps: true }
);

sellerLedgerEntrySchema.index(
  { shipment: 1, type: 1 },
  {
    unique: true,
    partialFilterExpression: { shipment: { $exists: true, $ne: null } },
  }
);
sellerLedgerEntrySchema.index({ seller: 1, status: 1, availableAt: 1 });

const SellerLedgerEntry = mongoose.model(
  "SellerLedgerEntry",
  sellerLedgerEntrySchema
);
export default SellerLedgerEntry;
