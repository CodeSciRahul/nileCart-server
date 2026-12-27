import Payout from "../models/Payout.js";

export { Payout };

export const create = (data) => Payout.create(data);
export const find = (filter = {}, options) => Payout.find(filter, null, options);
export const findOne = (filter) => Payout.findOne(filter);
export const findById = (id) => Payout.findById(id);
export const findByIdAndUpdate = (id, update, options) =>
  Payout.findByIdAndUpdate(id, update, options);
export const findOneAndUpdate = (filter, update, options) =>
  Payout.findOneAndUpdate(filter, update, options);
export const countDocuments = (filter = {}) => Payout.countDocuments(filter);
export const aggregate = (pipeline) => Payout.aggregate(pipeline);
