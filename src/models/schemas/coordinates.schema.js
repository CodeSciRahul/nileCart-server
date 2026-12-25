import mongoose from "mongoose";

/**
 * Reusable WGS84 geolocation coordinates for pickup and delivery stops.
 */
export const coordinatesSchema = new mongoose.Schema(
  {
    latitude: {
      type: Number,
      min: -90,
      max: 90,
    },
    longitude: {
      type: Number,
      min: -180,
      max: 180,
    },
  },
  { _id: false }
);
