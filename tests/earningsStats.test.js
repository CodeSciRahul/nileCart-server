import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import mongoose from "mongoose";
import { createApp } from "../src/app.js";
import { connectDB } from "../src/config/database.js";
import User from "../src/models/User.js";
import Seller from "../src/models/Seller.js";
import Category from "../src/models/Category.js";
import Product from "../src/models/Product.js";
import Order from "../src/models/Order.js";
import Shipment from "../src/models/Shipment.js";
import SellerLedgerEntry from "../src/models/SellerLedgerEntry.js";
import { issueAuthToken } from "../src/utils/helpers/authCookieHelpers.js";

const DAY_MS = 86_400_000;
const PREFIX = `test_earn_${Date.now()}`;

let server;
let baseUrl;
let adminToken;
let sellerToken;
let customerUser;
let sellerDoc;
let productDoc;
let categoryDoc;

const createdOrderIds = [];
const createdShipmentIds = [];
const createdLedgerIds = [];

test.before(async () => {
  await connectDB();

  const [adminUser, sellerOwner, buyer] = await Promise.all([
    User.create({
      name: "Earnings Admin",
      email: `${PREFIX}_admin@example.com`,
      role: "admin",
      isActive: true,
    }),
    User.create({
      name: "Earnings Seller",
      email: `${PREFIX}_seller@example.com`,
      role: "seller",
      isActive: true,
    }),
    User.create({
      name: "Earnings Buyer",
      email: `${PREFIX}_buyer@example.com`,
      role: "customer",
      isActive: true,
    }),
  ]);

  customerUser = buyer;
  adminToken = issueAuthToken(adminUser._id);
  sellerToken = issueAuthToken(sellerOwner._id);

  sellerDoc = await Seller.create({
    user: sellerOwner._id,
    storeName: `${PREFIX} Crafts`,
    storeSlug: `${PREFIX}-crafts`,
    nationalId: `${PREFIX}-NID`,
    approvalStatus: "Approved",
    isActive: true,
    commissionRate: 10,
  });

  categoryDoc = await Category.create({
    name: `${PREFIX} Cat`,
    slug: `${PREFIX}-cat`,
    department: "men",
  });

  productDoc = await Product.create({
    seller: sellerDoc._id,
    title: "Ugandan Coffee Gift Box",
    slug: `${PREFIX}-coffee-box`,
    category: categoryDoc._id,
    variants: [
      {
        sku: `${PREFIX}-SKU`,
        price: 50000,
        mrp: 60000,
        stock: 100,
      },
    ],
  });

  server = http.createServer(createApp());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (createdLedgerIds.length) {
    await SellerLedgerEntry.deleteMany({ _id: { $in: createdLedgerIds } });
  }
  if (createdShipmentIds.length) {
    await Shipment.deleteMany({ _id: { $in: createdShipmentIds } });
  }
  if (createdOrderIds.length) {
    await Order.deleteMany({ _id: { $in: createdOrderIds } });
  }
  if (productDoc) await Product.deleteOne({ _id: productDoc._id });
  if (categoryDoc) await Category.deleteOne({ _id: categoryDoc._id });
  if (sellerDoc) await Seller.deleteOne({ _id: sellerDoc._id });
  await User.deleteMany({ email: { $regex: `^${PREFIX}_` } });
  await mongoose.disconnect();
});

const createOrderWithShipment = async ({
  suffix,
  amount,
  createdAt,
  orderStatus = "delivered",
  shipmentStatus = "delivered",
  paymentMethod = "cod",
  paymentStatus = "pending",
  shippingFee = 0,
  withLedger = false,
}) => {
  const order = await Order.create({
    user: customerUser._id,
    orderNumber: `ORD-${PREFIX}-${suffix}`,
    items: [
      {
        product: productDoc._id,
        seller: sellerDoc._id,
        title: productDoc.title,
        quantity: 1,
        price: amount,
      },
    ],
    shippingAddress: {
      fullName: "Test Buyer",
      mobileNumber: "+256772999888",
      pincode: "256001",
      addressLine: "Plot 12 Acacia Ave",
      city: "Kampala",
      country: "Uganda",
    },
    paymentMethod,
    paymentStatus,
    orderStatus,
    subtotal: amount,
    discount: 0,
    shippingFee,
    total: amount + shippingFee,
  });
  await Order.collection.updateOne(
    { _id: order._id },
    { $set: { createdAt, updatedAt: createdAt } }
  );
  createdOrderIds.push(order._id);

  const shipment = await Shipment.create({
    shipmentNumber: `SHP-${PREFIX}-${suffix}`,
    order: order._id,
    seller: sellerDoc._id,
    type: "forward",
    items: [
      {
        product: productDoc._id,
        title: productDoc.title,
        quantity: 1,
        price: amount,
      },
    ],
    itemsSubtotal: amount,
    status: shipmentStatus,
  });
  await Shipment.collection.updateOne(
    { _id: shipment._id },
    { $set: { createdAt, updatedAt: createdAt } }
  );
  createdShipmentIds.push(shipment._id);

  if (withLedger) {
    const comm = Math.round(amount * 0.1);
    const entry = await SellerLedgerEntry.create({
      seller: sellerDoc._id,
      order: order._id,
      shipment: shipment._id,
      type: "shipment_earning",
      paymentMethod,
      codSettled: true,
      grossAmount: amount,
      couponDeduction: 0,
      commissionRate: 10,
      commissionAmount: comm,
      netAmount: amount - comm,
      currency: "UGX",
      status: "available",
    });
    createdLedgerIds.push(entry._id);
  }
};

test("GET /api/admin/stats and GET /api/sellers/me/stats return today/weekly/monthly/yearly UGX earnings & charts", async () => {
  const now = new Date();
  const threeDaysAgo = new Date(now.getTime() - 3 * DAY_MS);
  const fifteenDaysAgo = new Date(now.getTime() - 15 * DAY_MS);
  const sixtyDaysAgo = new Date(now.getTime() - 60 * DAY_MS);

  await createOrderWithShipment({
    suffix: "TODAY",
    amount: 20000,
    shippingFee: 5000,
    createdAt: now,
    withLedger: true,
  });
  await createOrderWithShipment({
    suffix: "WEEK",
    amount: 30000,
    createdAt: threeDaysAgo,
    orderStatus: "confirmed",
    shipmentStatus: "confirmed",
  });
  await createOrderWithShipment({
    suffix: "MONTH",
    amount: 50000,
    createdAt: fifteenDaysAgo,
    paymentMethod: "card",
    paymentStatus: "paid",
    withLedger: true,
  });
  await createOrderWithShipment({
    suffix: "YEAR",
    amount: 100000,
    createdAt: sixtyDaysAgo,
    withLedger: true,
  });

  // Excluded orders: cancelled and unpaid card checkout
  await createOrderWithShipment({
    suffix: "CANCELLED",
    amount: 99000,
    createdAt: now,
    orderStatus: "cancelled",
    shipmentStatus: "cancelled",
  });
  await createOrderWithShipment({
    suffix: "UNPAIDCARD",
    amount: 88000,
    createdAt: now,
    paymentMethod: "card",
    paymentStatus: "pending",
    orderStatus: "placed",
    shipmentStatus: "pending",
  });

  const sellerHttpRes = await fetch(`${baseUrl}/api/sellers/me/stats`, {
    headers: { Authorization: `Bearer ${sellerToken}` },
  });
  assert.equal(sellerHttpRes.status, 200);
  const sellerBody = await sellerHttpRes.json();
  assert.equal(sellerBody.success, true);

  const se = sellerBody.earnings;
  assert.equal(se.currency, "UGX");
  assert.equal(se.timezone, "Africa/Kampala");

  assert.equal(se.summary.today.netAmount, 18000);
  assert.equal(se.summary.today.grossAmount, 20000);
  assert.equal(se.summary.today.commissionAmount, 2000);
  assert.equal(se.summary.weekly.netAmount, 45000);
  assert.equal(se.summary.monthly.netAmount, 90000);
  assert.equal(se.summary.yearly.netAmount, 180000);

  assert.equal(se.charts.today.length, 24);
  assert.equal(se.charts.weekly.length, 7);
  assert.equal(se.charts.monthly.length, 30);
  assert.equal(se.charts.yearly.length, 12);

  const sumNet = (buckets) => buckets.reduce((acc, b) => acc + b.netAmount, 0);
  assert.equal(sumNet(se.charts.today), se.summary.today.netAmount);
  assert.equal(sumNet(se.charts.weekly), se.summary.weekly.netAmount);
  assert.equal(sumNet(se.charts.monthly), se.summary.monthly.netAmount);
  assert.equal(sumNet(se.charts.yearly), se.summary.yearly.netAmount);

  const adminHttpRes = await fetch(`${baseUrl}/api/admin/stats`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(adminHttpRes.status, 200);
  const adminBody = await adminHttpRes.json();
  assert.equal(adminBody.success, true);

  const ae = adminBody.earnings;
  assert.equal(ae.currency, "UGX");
  assert.ok(ae.summary.today.grossAmount >= 25000);
  assert.ok(ae.summary.today.commissionAmount >= 2000);
  assert.ok(ae.summary.weekly.grossAmount >= 55000);
  assert.ok(ae.summary.monthly.grossAmount >= 105000);
  assert.ok(ae.summary.yearly.grossAmount >= 205000);

  const sumGross = (buckets) =>
    buckets.reduce((acc, b) => acc + b.grossAmount, 0);
  assert.equal(sumGross(ae.charts.today), ae.summary.today.grossAmount);
  assert.equal(sumGross(ae.charts.weekly), ae.summary.weekly.grossAmount);
  assert.equal(sumGross(ae.charts.monthly), ae.summary.monthly.grossAmount);
  assert.equal(sumGross(ae.charts.yearly), ae.summary.yearly.grossAmount);
});
