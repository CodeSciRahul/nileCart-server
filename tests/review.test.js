import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { connectDB } from "../src/config/database.js";
import User from "../src/models/User.js";
import Seller from "../src/models/Seller.js";
import Category from "../src/models/Category.js";
import Product from "../src/models/Product.js";
import Order from "../src/models/Order.js";
import Shipment from "../src/models/Shipment.js";
import Review from "../src/models/Review.js";
import * as ReviewService from "../src/services/review.service.js";

const PREFIX = `test_review_${Date.now()}`;
const cleanupIds = {
  users: [],
  sellers: [],
  categories: [],
  products: [],
  orders: [],
  shipments: [],
  reviews: [],
};

test.before(async () => {
  await connectDB();
});

test.after(async () => {
  if (cleanupIds.reviews.length) await Review.deleteMany({ _id: { $in: cleanupIds.reviews } });
  if (cleanupIds.shipments.length) await Shipment.deleteMany({ _id: { $in: cleanupIds.shipments } });
  if (cleanupIds.orders.length) await Order.deleteMany({ _id: { $in: cleanupIds.orders } });
  if (cleanupIds.products.length) await Product.deleteMany({ _id: { $in: cleanupIds.products } });
  if (cleanupIds.categories.length) await Category.deleteMany({ _id: { $in: cleanupIds.categories } });
  if (cleanupIds.sellers.length) await Seller.deleteMany({ _id: { $in: cleanupIds.sellers } });
  if (cleanupIds.users.length) await User.deleteMany({ _id: { $in: cleanupIds.users } });
  await mongoose.disconnect();
});

test("Review eligibility checks delivered/partially_delivered purchases and updates existing review", async () => {
  const customer = await User.create({
    email: `${PREFIX}_cust@example.com`,
    name: "Reviewer",
    role: "customer",
  });
  const sellerUser = await User.create({
    email: `${PREFIX}_seller@example.com`,
    name: "Review Seller",
    role: "seller",
  });
  cleanupIds.users.push(customer._id, sellerUser._id);

  const seller = await Seller.create({
    user: sellerUser._id,
    storeName: `${PREFIX} Store`,
    storeSlug: `${PREFIX}-store`,
    nationalId: `${PREFIX}-NID`,
    approvalStatus: "Approved",
    isActive: true,
    bankDetails: {
      accountHolderName: "Seller",
      accountNumber: "12345",
      ifscCode: "UG01",
    },
  });
  cleanupIds.sellers.push(seller._id);

  const category = await Category.create({
    name: `${PREFIX} Cat`,
    slug: `${PREFIX}-cat`,
    department: "men",
  });
  cleanupIds.categories.push(category._id);

  const product = await Product.create({
    seller: seller._id,
    title: "Test Jacket",
    slug: `${PREFIX}-jacket`,
    category: category._id,
    variants: [{ sku: `${PREFIX}-SKU`, stock: 5, price: 500, mrp: 600 }],
  });
  cleanupIds.products.push(product._id);

  // Before purchase
  const before = await ReviewService.getReviewEligibility(
    customer._id,
    String(product._id)
  );
  assert.equal(before.hasPurchased, false);
  assert.equal(before.existingReview, null);

  // Partially delivered order where this seller's shipment is delivered
  const order = await Order.create({
    user: customer._id,
    orderNumber: `${PREFIX}-ORD-1`,
    items: [{ product: product._id, seller: seller._id, title: "Test Jacket", quantity: 1, price: 500 }],
    orderStatus: "partially_delivered",
    subtotal: 500,
    total: 500,
  });
  cleanupIds.orders.push(order._id);

  const shipment = await Shipment.create({
    shipmentNumber: `${order.orderNumber}-S1`,
    order: order._id,
    seller: seller._id,
    type: "forward",
    items: [{ product: product._id, title: "Test Jacket", quantity: 1, price: 500 }],
    itemsSubtotal: 500,
    status: "delivered",
  });
  cleanupIds.shipments.push(shipment._id);

  const eligible = await ReviewService.getReviewEligibility(
    customer._id,
    String(product._id)
  );
  assert.equal(eligible.hasPurchased, true);
  assert.equal(eligible.orderId, String(order._id));
  assert.equal(eligible.existingReview, null);

  // Create and update review
  const created = await ReviewService.createReview(customer._id, {
    productId: String(product._id),
    orderId: String(order._id),
    rating: 4,
    title: "Nice",
    comment: "Fits well",
  });
  cleanupIds.reviews.push(created.review._id);
  assert.equal(created.review.isVerifiedPurchase, true);

  const updated = await ReviewService.updateReview(customer._id, created.review._id, {
    rating: 5,
    title: "Great!",
  });
  assert.equal(updated.review.rating, 5);
  assert.equal(updated.review.title, "Great!");

  const after = await ReviewService.getReviewEligibility(
    customer._id,
    String(product._id)
  );
  assert.equal(after.hasPurchased, true);
  assert.equal(after.existingReview?.rating, 5);
});
