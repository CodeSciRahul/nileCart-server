import mongoose from "mongoose";
import { coordinatesSchema } from "./schemas/coordinates.schema.js";

const orderItemSchema = new mongoose.Schema({
  product: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Product",
    required: true,
  },
  seller: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Seller",
  },
  variantSku: String,
  title: String,
  size: String,
  color: String,
  image: String,
  quantity: { type: Number, required: true, min: 1 },
  price: { type: Number, required: true },
  mrp: Number,
});

const orderSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    orderNumber: {
      type: String,
      unique: true,
      required: true,
    },
    items: [orderItemSchema],
    shippingAddress: {
      fullName: String,
      mobileNumber: String,
      pincode: String,
      addressLine: String,
      locality: String,
      city: String,
      state: String,
      country: String,
      coordinates: coordinatesSchema,
    },
    paymentMethod: {
      type: String,
      enum: ["cod", "card"],
      default: "cod",
    },
    paymentStatus: {
      type: String,
      enum: ["pending", "paid", "failed", "refunded"],
      default: "pending",
    },
    flutterwave: {
      txRef: { type: String, unique: true, sparse: true, index: true },
      transactionId: String,
      flwRef: String,
      checkoutUrl: String,
      channel: String,
      currency: String,
      paidAt: Date,
      verifiedAt: Date,
      paymentReminderSentAt: Date,
      lastVerificationSource: {
        type: String,
        enum: ["redirect", "webhook", "manual", "system"],
      },
    },
    orderStatus: {
      type: String,
      enum: [
        "placed",
        "confirmed",
        "packed",
        "partially_shipped",
        "shipped",
        "out_for_delivery",
        "partially_delivered",
        "delivered",
        "delivery_failed",
        "cancelled",
        "returned",
      ],
      default: "placed",
    },
    subtotal: { type: Number, required: true },
    discount: { type: Number, default: 0 },
    shippingFee: { type: Number, default: 0 },
    total: { type: Number, required: true },
    refundedAmount: { type: Number, default: 0, min: 0 },
    refundedAt: Date,
    couponCode: String,
    statusHistory: [
      {
        status: String,
        note: String,
        at: { type: Date, default: Date.now },
      },
    ],
    deliveredAt: Date,
    cancelledAt: Date,
    cancelReason: String,
  },
  { timestamps: true }
);

const Order = mongoose.model("Order", orderSchema);
export default Order;
