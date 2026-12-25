import DeliveryOutbox from "../models/DeliveryOutbox.js";

export { DeliveryOutbox };

export const find = (filter = {}, options) =>
  DeliveryOutbox.find(filter, null, options);
export const findOne = (filter) => DeliveryOutbox.findOne(filter);
export const create = (data) => DeliveryOutbox.create(data);
export const findOneAndUpdate = (filter, update, options) =>
  DeliveryOutbox.findOneAndUpdate(filter, update, options);
export const countDocuments = (filter = {}) =>
  DeliveryOutbox.countDocuments(filter);
