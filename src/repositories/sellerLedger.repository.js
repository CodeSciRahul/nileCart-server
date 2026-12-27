import SellerLedgerEntry from "../models/SellerLedgerEntry.js";

export { SellerLedgerEntry };

export const create = (data) => SellerLedgerEntry.create(data);
export const find = (filter = {}, options) =>
  SellerLedgerEntry.find(filter, null, options);
export const findOne = (filter) => SellerLedgerEntry.findOne(filter);
export const findById = (id) => SellerLedgerEntry.findById(id);
export const countDocuments = (filter = {}) =>
  SellerLedgerEntry.countDocuments(filter);
export const updateMany = (filter, update, options) =>
  SellerLedgerEntry.updateMany(filter, update, options);
export const aggregate = (pipeline) => SellerLedgerEntry.aggregate(pipeline);
