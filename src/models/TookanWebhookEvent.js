import mongoose from "mongoose";

const tookanWebhookEventSchema = new mongoose.Schema(
  {
    eventKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    jobId: {
      type: Number,
      index: true,
    },
    jobStatus: Number,
    jobState: String,
    orderId: String,
    pickupDeliveryRelationship: String,
    processingStatus: {
      type: String,
      enum: ["processed", "ignored", "failed"],
      default: "processed",
    },
    errorMessage: String,
    payload: mongoose.Schema.Types.Mixed,
    processedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true }
);

const TookanWebhookEvent = mongoose.model(
  "TookanWebhookEvent",
  tookanWebhookEventSchema
);

export default TookanWebhookEvent;
