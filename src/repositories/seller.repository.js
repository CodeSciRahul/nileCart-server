import Seller from "../models/Seller.js";

export { Seller };

export const find = (filter, options) => Seller.find(filter, null, options);
export const findOne = (filter) => Seller.findOne(filter);
export const findById = (id) => Seller.findById(id);
export const findByIdAndUpdate = (id, update, options) =>
  Seller.findByIdAndUpdate(id, update, options);
export const create = (data) => Seller.create(data);
export const countDocuments = (filter) => Seller.countDocuments(filter);
export const aggregate = (pipeline) => Seller.aggregate(pipeline);

export const findByUser = (userId) => Seller.findOne({ user: userId });

export const findApprovedByUser = (userId) =>
  Seller.findOne({ user: userId, approvalStatus: "Approved", isActive: { $ne: false } });

export const findBySlug = (storeSlug) =>
  Seller.findOne({ storeSlug, approvalStatus: "Approved", isActive: { $ne: false } });

export const findActiveApprovedIds = async () => {
  const sellers = await Seller.find({
    approvalStatus: "Approved",
    isActive: { $ne: false },
  })
    .select("_id")
    .lean();
  return sellers.map((s) => s._id);
};

export const isSellerActiveApproved = async (sellerId) => {
  if (!sellerId) return false;
  const seller = await Seller.findOne({
    _id: sellerId,
    approvalStatus: "Approved",
    isActive: { $ne: false },
  })
    .select("_id")
    .lean();
  return Boolean(seller);
};

export const findAllSorted = (filter = {}) =>
  Seller.find(filter).sort("-createdAt").populate("user", "name email mobileNumber");
