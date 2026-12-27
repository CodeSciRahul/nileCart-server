import mongoose from "mongoose";
import { storedImageSchema } from "./schemas/storedImage.schema.js";
import { coordinatesSchema } from "./schemas/coordinates.schema.js";

const sellerSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
    },
    storeName: {
      type: String,
      required: true,
      trim: true,
    },
    storeSlug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    logo: storedImageSchema,
    banner: storedImageSchema,
    description: String,
    tinNumber: {
      type: String,
      trim: true,
    },
    nationalId: {
      type: String,
      trim: true,
      required: true,
      unique: true,
    },  
    address: {
      addressLine: { type: String, trim: true },
      city: { type: String, trim: true },
      state: { type: String, trim: true },
      country: { type: String, trim: true },
      pincode: { type: String, trim: true },
      coordinates: coordinatesSchema,
    },
    tookan: {
      teamId: Number,
      merchantId: Number,
      pickupPhone: { type: String, trim: true },
    },
    bankDetails: {
      accountHolderName: { type: String, trim: true },
      accountNumber: { type: String, trim: true },
      ifscCode: { type: String, trim: true },
    },
    payoutProfile: {
      method: {
        type: String,
        enum: ["mobile_money", "bank"],
        default: "mobile_money",
      },
      currency: { type: String, default: "UGX", trim: true },
      network: { type: String, trim: true },
      phoneNumber: { type: String, trim: true },
      bankCode: { type: String, trim: true },
      bankName: { type: String, trim: true },
      branchCode: { type: String, trim: true },
      branchName: { type: String, trim: true },
      accountNumber: { type: String, trim: true },
      accountHolderName: { type: String, trim: true },
      verifiedAt: Date,
    },
    commissionRate: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    rating: {
      average: { type: Number, default: 0, min: 0, max: 5 },
      count: { type: Number, default: 0, min: 0 },
    },
    documents: {
      idProof: storedImageSchema,
      businessProof: storedImageSchema,
      addressProof: storedImageSchema,
    },
    isMobileVerified: {
      type: Boolean,
      default: false,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    approvalStatus: {
      type: String,
      enum: ["Pending", "Approved", "Rejected"],
      default: "Pending",
    },
    rejectionReason: {
      type: String,
      trim: true,
    },
  },
  { timestamps: true }
);

sellerSchema.index({ storeName: "text", description: "text" });
sellerSchema.index({ isActive: 1, isVerified: 1 });

const Seller = mongoose.model("Seller", sellerSchema);
export default Seller;
