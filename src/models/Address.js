import mongoose from "mongoose";
import { coordinatesSchema } from "./schemas/coordinates.schema.js";

const addressSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    fullName: { type: String, required: true },
    mobileNumber: { type: String, required: true },
    pincode: { type: String, required: true },
    addressLine: { type: String, required: true },
    locality: String,
    city: { type: String, required: true },
    state: { type: String, required: true },
    country: { type: String, default: "Uganda" },
    coordinates: coordinatesSchema,
    addressType: {
      type: String,
      enum: ["Home", "Work", "Other"],
      default: "Home",
    },
    isDefault: { type: Boolean, default: false },
  },
  { timestamps: true }
);

const Address = mongoose.model("Address", addressSchema);
export default Address;
