import mongoose from "mongoose";

const payoutSchema = new mongoose.Schema(
  {
    payoutNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    seller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Seller",
      required: true,
      index: true,
    },
    ledgerEntries: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "SellerLedgerEntry",
      },
    ],
    grossAmount: {
      type: Number,
      default: 0,
    },
    commissionAmount: {
      type: Number,
      default: 0,
    },
    adjustmentsAmount: {
      type: Number,
      default: 0,
    },
    transferFee: {
      type: Number,
      default: 0,
      min: 0,
    },
    feeBearer: {
      type: String,
      enum: ["platform", "seller"],
      default: "platform",
    },
    netAmount: {
      type: Number,
      required: true,
      min: 1,
    },
    currency: {
      type: String,
      default: "UGX",
      trim: true,
    },
    destination: {
      method: {
        type: String,
        enum: ["mobile_money", "bank", "manual"],
        required: true,
      },
      network: String,
      phoneNumber: String,
      bankCode: String,
      bankName: String,
      branchCode: String,
      branchName: String,
      accountNumber: String,
      accountHolderName: String,
    },
    mode: {
      type: String,
      enum: ["flutterwave", "manual"],
      default: "flutterwave",
    },
    status: {
      type: String,
      enum: ["pending", "processing", "paid", "failed", "cancelled"],
      default: "pending",
      index: true,
    },
    idempotencyKey: {
      type: String,
      unique: true,
      sparse: true,
    },
    attemptCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    flutterwave: {
      transferId: { type: String, index: true, sparse: true },
      reference: { type: String, index: true, sparse: true },
      status: String,
      completeMessage: String,
      fee: Number,
      initiatedAt: Date,
      completedAt: Date,
      raw: mongoose.Schema.Types.Mixed,
    },
    manualReference: {
      type: String,
      trim: true,
    },
    note: {
      type: String,
      trim: true,
    },
    failureReason: {
      type: String,
      trim: true,
    },
    initiatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    paidAt: Date,
  },
  { timestamps: true }
);

payoutSchema.index({ seller: 1, createdAt: -1 });
payoutSchema.index({ status: 1, createdAt: 1 });

const Payout = mongoose.model("Payout", payoutSchema);
export default Payout;
