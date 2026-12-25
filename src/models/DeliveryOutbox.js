import mongoose from "mongoose";

const deliveryOutboxSchema = new mongoose.Schema(
  {
    shipment: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shipment",
      required: true,
      index: true,
    },
    operation: {
      type: String,
      enum: [
        "create_task",
        "cancel_task",
        "edit_task",
        "ready_to_dispatch",
        "re_autoassign",
        "create_return_task",
      ],
      required: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    payload: mongoose.Schema.Types.Mixed,
    status: {
      type: String,
      enum: ["pending", "processing", "completed", "dead_letter"],
      default: "pending",
      index: true,
    },
    attempts: {
      type: Number,
      default: 0,
    },
    maxAttempts: {
      type: Number,
      default: 5,
    },
    nextRetryAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    lastError: String,
    completedAt: Date,
  },
  { timestamps: true }
);

deliveryOutboxSchema.index({ status: 1, nextRetryAt: 1 });

const DeliveryOutbox = mongoose.model("DeliveryOutbox", deliveryOutboxSchema);
export default DeliveryOutbox;
