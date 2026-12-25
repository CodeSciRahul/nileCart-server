import mongoose from "mongoose";
import * as ReviewRepository from "../repositories/review.repository.js";
import * as ProductRepository from "../repositories/product.repository.js";
import * as OrderRepository from "../repositories/order.repository.js";
import * as ShipmentRepository from "../repositories/shipment.repository.js";
import {
  getImageUrl,
  normalizeStoredImages,
  toPublicImageUrls,
} from "../utils/helpers/storedImageHelpers.js";
import { createError } from "../utils/AppError.js";

const formatReview = (review) => {
  if (!review) return null;
  const obj = review.toObject ? review.toObject() : { ...review };
  return {
    ...obj,
    images: toPublicImageUrls(obj.images),
    user: obj.user
      ? { ...obj.user, avatar: getImageUrl(obj.user.avatar) }
      : obj.user,
  };
};

const refreshProductRating = async (productId) => {
  const objectId =
    typeof productId === "string" ? new mongoose.Types.ObjectId(productId) : productId;
  const stats = await ReviewRepository.aggregate([
    { $match: { product: objectId, isApproved: true } },
    {
      $group: {
        _id: "$product",
        average: { $avg: "$rating" },
        count: { $sum: 1 },
      },
    },
  ]);

  const average = stats[0]?.average ? Math.round(stats[0].average * 10) / 10 : 0;
  const count = stats[0]?.count || 0;

  await ProductRepository.findByIdAndUpdate(productId, {
    rating: { average, count },
  });
};

const findDeliveredOrderForProduct = async (userId, productId) => {
  const deliveredOrder = await OrderRepository.findOne({
    user: userId,
    orderStatus: "delivered",
    "items.product": productId,
  }).sort("-createdAt");

  if (deliveredOrder) return deliveredOrder;

  const partialOrders = await OrderRepository.find(
    {
      user: userId,
      orderStatus: "partially_delivered",
      "items.product": productId,
    },
    { sort: { createdAt: -1 } }
  );

  for (const order of partialOrders) {
    const deliveredShipment = await ShipmentRepository.findOne({
      order: order._id,
      type: "forward",
      status: "delivered",
      "items.product": productId,
    });
    if (deliveredShipment) return order;
  }

  return null;
};

export const getProductReviews = async (productId, { page = 1, limit = 10 }) => {
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(30, parseInt(limit, 10) || 10);
  const skip = (pageNum - 1) * limitNum;

  const filter = {
    product: productId,
    isApproved: true,
  };

  const reviews = await ReviewRepository.find(filter)
    .populate("user", "name avatar")
    .sort("-createdAt")
    .skip(skip)
    .limit(limitNum);

  const total = await ReviewRepository.countDocuments(filter);

  return {
    reviews: reviews.map(formatReview),
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum),
    },
  };
};

export const getReviewEligibility = async (userId, productId) => {
  if (!mongoose.Types.ObjectId.isValid(productId)) {
    throw createError("Invalid product ID", 400);
  }

  const [deliveredOrder, existingReview] = await Promise.all([
    findDeliveredOrderForProduct(userId, productId),
    ReviewRepository.findOne({ user: userId, product: productId }).populate(
      "user",
      "name avatar"
    ),
  ]);

  return {
    hasPurchased: Boolean(deliveredOrder),
    orderId: deliveredOrder?._id ? String(deliveredOrder._id) : undefined,
    existingReview: formatReview(existingReview),
  };
};

export const createReview = async (userId, body) => {
  const { productId, rating, title, comment, orderId, images } = body;

  if (!productId || !rating) {
    throw createError("productId and rating are required");
  }

  const product = await ProductRepository.findById(productId);
  if (!product) throw createError("Product not found", 404);

  let isVerifiedPurchase = false;
  if (orderId) {
    const order = await OrderRepository.findOne({
      _id: orderId,
      user: userId,
      orderStatus: { $in: ["delivered", "partially_delivered"] },
      "items.product": productId,
    });
    isVerifiedPurchase = !!order;
  } else {
    const deliveredOrder = await findDeliveredOrderForProduct(userId, productId);
    isVerifiedPurchase = !!deliveredOrder;
  }

  const review = await ReviewRepository.create({
    user: userId,
    product: productId,
    order: orderId,
    rating,
    title,
    comment,
    images: normalizeStoredImages(images),
    isVerifiedPurchase,
  });

  await refreshProductRating(productId);
  const populated = await ReviewRepository.findById(review._id).populate(
    "user",
    "name avatar"
  );
  return { review: formatReview(populated || review), __status: 201 };
};

export const updateReview = async (userId, reviewId, body) => {
  const review = await ReviewRepository.findOne({
    _id: reviewId,
    user: userId,
  });
  if (!review) throw createError("Review not found", 404);

  if (body.rating !== undefined) review.rating = body.rating;
  if (body.title !== undefined) review.title = body.title;
  if (body.comment !== undefined) review.comment = body.comment;
  if (body.images !== undefined) review.images = normalizeStoredImages(body.images);

  await review.save();
  await refreshProductRating(review.product);

  const populated = await ReviewRepository.findById(review._id).populate(
    "user",
    "name avatar"
  );
  return { review: formatReview(populated || review) };
};

export const deleteReview = async (userId, reviewId) => {
  const review = await ReviewRepository.findOneAndDelete({
    _id: reviewId,
    user: userId,
  });

  if (!review) throw createError("Review not found", 404);
  await refreshProductRating(review.product);
  return { message: "Review deleted" };
};
