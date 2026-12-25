import Shipment from "../models/Shipment.js";

export { Shipment };

export const find = (filter = {}, options) => Shipment.find(filter, null, options);
export const findOne = (filter) => Shipment.findOne(filter);
export const findById = (id) => Shipment.findById(id);
export const findByIdAndUpdate = (id, update, options) =>
  Shipment.findByIdAndUpdate(id, update, options);
export const findOneAndUpdate = (filter, update, options) =>
  Shipment.findOneAndUpdate(filter, update, options);
export const create = (data) => Shipment.create(data);
export const insertMany = (docs) => Shipment.insertMany(docs);
export const countDocuments = (filter = {}) => Shipment.countDocuments(filter);

export const findByOrder = (orderId, filter = {}) =>
  Shipment.find({ order: orderId, ...filter }).sort("createdAt");

export const findByTookanJobId = (jobId) => {
  const numericJobId = Number(jobId);
  if (!Number.isFinite(numericJobId)) return null;
  return Shipment.findOne({
    $or: [
      { "tookan.pickupJobId": numericJobId },
      { "tookan.deliveryJobId": numericJobId },
    ],
  });
};

export const findByRelationship = (relationship) =>
  Shipment.findOne({ "tookan.pickupDeliveryRelationship": relationship });
