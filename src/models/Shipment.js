import mongoose from "mongoose";
import { coordinatesSchema } from "./schemas/coordinates.schema.js";

export const SHIPMENT_STATUSES = [
  "pending",
  "confirmed",
  "packed",
  "awaiting_assignment",
  "rider_assigned",
  "rider_accepted",
  "heading_to_pickup",
  "arrived_at_pickup",
  "picked_up",
  "out_for_delivery",
  "arrived_at_customer",
  "delivered",
  "pickup_failed",
  "delivery_failed",
  "rto_initiated",
  "returned",
  "cancelled",
];

const shipmentItemSchema = new mongoose.Schema(
  {
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    variantSku: String,
    title: String,
    size: String,
    color: String,
    image: String,
    quantity: { type: Number, required: true, min: 1 },
    price: { type: Number, required: true, min: 0 },
    mrp: Number,
  },
  { _id: false }
);

const shipmentSchema = new mongoose.Schema(
  {
    shipmentNumber: {
      type: String,
      required: true,
      unique: true,
    },
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    seller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Seller",
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: ["forward", "return"],
      default: "forward",
    },
    parentShipment: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shipment",
    },
    items: [shipmentItemSchema],
    itemsSubtotal: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: SHIPMENT_STATUSES,
      default: "pending",
      index: true,
    },
    pickupAddress: {
      storeName: String,
      contactName: String,
      mobileNumber: String,
      email: String,
      addressLine: String,
      city: String,
      state: String,
      country: String,
      pincode: String,
      coordinates: coordinatesSchema,
    },
    deliveryAddress: {
      fullName: String,
      mobileNumber: String,
      email: String,
      addressLine: String,
      locality: String,
      city: String,
      state: String,
      country: String,
      pincode: String,
      coordinates: coordinatesSchema,
    },
    tookan: {
      mode: {
        type: String,
        enum: ["linked", "combined"],
        default: "linked",
      },
      pickupJobId: { type: Number, index: true, sparse: true },
      deliveryJobId: { type: Number, index: true, sparse: true },
      pickupDeliveryRelationship: { type: String, index: true, sparse: true },
      pickupOrderId: String,
      deliveryOrderId: String,
      jobHash: String,
      deliveryHash: String,
      jobToken: String,
      pickupJobStatus: Number,
      deliveryJobStatus: Number,
      teamId: Number,
      fleetId: String,
      fleetName: String,
      fleetPhone: String,
      pickupTrackingLink: String,
      deliveryTrackingLink: String,
      syncState: {
        type: String,
        enum: ["idle", "queued", "creating", "synced", "failed"],
        default: "idle",
      },
      lastError: String,
      lastWebhookAt: Date,
      lastSyncedAt: Date,
    },
    otp: {
      pickupOtp: { type: String, select: false },
      deliveryOtp: { type: String, select: false },
    },
    pod: {
      signatureUrl: String,
      imageUrls: { type: [String], default: [] },
      notes: String,
      completedAt: Date,
    },
    codAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    codCollected: {
      type: Boolean,
      default: false,
    },
    codSettled: {
      type: Boolean,
      default: false,
    },
    codSettledAt: Date,
    codSettledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    codRemittanceNote: {
      type: String,
      trim: true,
    },
    attemptCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      default: 3,
      min: 1,
    },
    scheduledPickupAt: Date,
    scheduledDeliveryAt: Date,
    estimatedDeliveryAt: Date,
    pickedUpAt: Date,
    deliveredAt: Date,
    cancelledAt: Date,
    failureReason: String,
    cancelReason: String,
    returnReason: String,
    idempotencyKey: {
      type: String,
      unique: true,
      sparse: true,
    },
    statusHistory: [
      {
        status: String,
        note: String,
        source: {
          type: String,
          enum: ["system", "seller", "customer", "admin", "tookan_webhook", "tookan_sync"],
          default: "system",
        },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

shipmentSchema.index({ order: 1, seller: 1, type: 1 });
shipmentSchema.index({ "tookan.syncState": 1, status: 1 });

const Shipment = mongoose.model("Shipment", shipmentSchema);
export default Shipment;
