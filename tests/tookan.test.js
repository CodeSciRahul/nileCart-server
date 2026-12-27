import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { connectDB } from "../src/config/database.js";
import { appConfig } from "../src/config/index.js";
import User from "../src/models/User.js";
import Seller from "../src/models/Seller.js";
import Category from "../src/models/Category.js";
import Product from "../src/models/Product.js";
import Address from "../src/models/Address.js";
import Cart from "../src/models/Cart.js";
import Order from "../src/models/Order.js";
import Shipment from "../src/models/Shipment.js";
import SellerLedgerEntry from "../src/models/SellerLedgerEntry.js";
import TookanWebhookEvent from "../src/models/TookanWebhookEvent.js";
import DeliveryOutbox from "../src/models/DeliveryOutbox.js";
import { buildOrderFromCart } from "../src/utils/helpers/orderBuilder.js";
import {
  deriveParentOrderStatus,
  calculateShipmentRefundAmount,
} from "../src/utils/helpers/shipmentHelpers.js";
import {
  formatTookanDatetime,
  dispatchShipmentToTookan,
  handleTookanWebhook,
  processDeliveryOutbox,
  checkDeliveryServiceability,
  clearServiceabilityCache,
} from "../src/services/tookan.service.js";
import { rejectSellerShipment } from "../src/services/order.service.js";
import { verifyTookanWebhook } from "../src/middlewares/tookanWebhook.middleware.js";

const TEST_PREFIX = `test_tookan_${Date.now()}`;
const createdIds = {
  users: [],
  sellers: [],
  categories: [],
  products: [],
  addresses: [],
  orders: [],
  shipments: [],
};

const cleanup = async () => {
  if (createdIds.orders.length) {
    await SellerLedgerEntry.deleteMany({ order: { $in: createdIds.orders } });
    await Shipment.deleteMany({ order: { $in: createdIds.orders } });
    await DeliveryOutbox.deleteMany({ shipment: { $in: createdIds.shipments } });
    await Order.deleteMany({ _id: { $in: createdIds.orders } });
  }
  await TookanWebhookEvent.deleteMany({
    jobId: { $in: [910001, 910002, 920001, 920002] },
  });
  if (createdIds.addresses.length) {
    await Address.deleteMany({ _id: { $in: createdIds.addresses } });
  }
  if (createdIds.users.length) {
    await Cart.deleteMany({ user: { $in: createdIds.users } });
  }
  if (createdIds.products.length) {
    await Product.deleteMany({ _id: { $in: createdIds.products } });
  }
  if (createdIds.categories.length) {
    await Category.deleteMany({ _id: { $in: createdIds.categories } });
  }
  if (createdIds.sellers.length) {
    await Seller.deleteMany({ _id: { $in: createdIds.sellers } });
  }
  if (createdIds.users.length) {
    await User.deleteMany({ _id: { $in: createdIds.users } });
  }
};

test.before(async () => {
  await connectDB();
});

test.after(async () => {
  await cleanup();
  await mongoose.disconnect();
});

test("Tookan datetime formatter handles inverted UTC offset (EAT -180)", () => {
  const utcDate = new Date("2026-12-22T10:00:00.000Z");
  // UTC 10:00 + 3h (EAT = -180) => 13:00:00 local
  assert.equal(formatTookanDatetime(utcDate, -180), "2026-12-22 13:00:00");
  // IST -330 => 15:30:00 local
  assert.equal(formatTookanDatetime(utcDate, -330), "2026-12-22 15:30:00");
});

test("deriveParentOrderStatus aggregates multi-seller shipment states accurately", () => {
  assert.equal(
    deriveParentOrderStatus([{ status: "confirmed" }, { status: "pending" }]),
    "confirmed"
  );
  assert.equal(
    deriveParentOrderStatus([{ status: "picked_up" }, { status: "packed" }]),
    "partially_shipped"
  );
  assert.equal(
    deriveParentOrderStatus([{ status: "picked_up" }, { status: "picked_up" }]),
    "shipped"
  );
  assert.equal(
    deriveParentOrderStatus([{ status: "delivered" }, { status: "out_for_delivery" }]),
    "partially_delivered"
  );
  assert.equal(
    deriveParentOrderStatus([{ status: "delivered" }, { status: "delivered" }]),
    "delivered"
  );
  assert.equal(
    deriveParentOrderStatus([{ status: "cancelled" }, { status: "cancelled" }]),
    "cancelled"
  );
});

test("verifyTookanWebhook enforces timing-safe shared secret check", () => {
  const prevSecret = appConfig.tookan.webhookSecret;
  appConfig.tookan.webhookSecret = "super_secret_tookan_key";

  const makeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (payload) => {
      res.body = payload;
      return res;
    };
    return res;
  };

  let nextCalled = false;
  const badRes = makeRes();
  verifyTookanWebhook(
    { body: { tookan_shared_secret: "wrong" }, headers: {} },
    badRes,
    () => {
      nextCalled = true;
    }
  );
  assert.equal(nextCalled, false);
  assert.equal(badRes.statusCode, 401);

  const okRes = makeRes();
  verifyTookanWebhook(
    { body: { tookan_shared_secret: "super_secret_tookan_key" }, headers: {} },
    okRes,
    () => {
      nextCalled = true;
    }
  );
  assert.equal(nextCalled, true);

  appConfig.tookan.webhookSecret = prevSecret;
});

test("Multi-seller checkout creates per-seller Shipments, dispatches Tookan, handles webhooks & rejection", async () => {
  const customer = await User.create({
    email: `${TEST_PREFIX}_cust@example.com`,
    name: "Kampala Shopper",
    mobileNumber: "+256772000001",
    role: "customer",
  });
  const sellerUserA = await User.create({
    email: `${TEST_PREFIX}_sa@example.com`,
    name: "Seller Alpha",
    mobileNumber: "+256772000002",
    role: "seller",
  });
  const sellerUserB = await User.create({
    email: `${TEST_PREFIX}_sb@example.com`,
    name: "Seller Beta",
    mobileNumber: "+256772000003",
    role: "seller",
  });
  createdIds.users.push(customer._id, sellerUserA._id, sellerUserB._id);

  const sellerA = await Seller.create({
    user: sellerUserA._id,
    storeName: `${TEST_PREFIX} Alpha Store`,
    storeSlug: `${TEST_PREFIX}-alpha`,
    nationalId: `${TEST_PREFIX}-NIDA`,
    approvalStatus: "Approved",
    isActive: true,
    address: {
      addressLine: "Plot 10 Kampala Road",
      city: "Kampala",
      state: "Central",
      country: "Uganda",
      pincode: "256001",
      coordinates: { latitude: 0.3136, longitude: 32.5811 },
    },
    bankDetails: {
      accountHolderName: "Alpha",
      accountNumber: "111111",
      ifscCode: "UG001",
    },
  });
  const sellerB = await Seller.create({
    user: sellerUserB._id,
    storeName: `${TEST_PREFIX} Beta Store`,
    storeSlug: `${TEST_PREFIX}-beta`,
    nationalId: `${TEST_PREFIX}-NIDB`,
    approvalStatus: "Approved",
    isActive: true,
    address: {
      addressLine: "Acacia Ave 42",
      city: "Kampala",
      state: "Central",
      country: "Uganda",
      pincode: "256002",
      coordinates: { latitude: 0.3321, longitude: 32.5865 },
    },
    bankDetails: {
      accountHolderName: "Beta",
      accountNumber: "222222",
      ifscCode: "UG002",
    },
  });
  createdIds.sellers.push(sellerA._id, sellerB._id);

  const category = await Category.create({
    name: `${TEST_PREFIX} Cat`,
    slug: `${TEST_PREFIX}-cat`,
    department: "men",
  });
  createdIds.categories.push(category._id);

  const prodA = await Product.create({
    seller: sellerA._id,
    title: "Linen Shirt",
    slug: `${TEST_PREFIX}-linen-shirt`,
    category: category._id,
    variants: [{ sku: `${TEST_PREFIX}-SKU-A`, size: "M", stock: 5, price: 600, mrp: 700 }],
  });
  const prodB = await Product.create({
    seller: sellerB._id,
    title: "Leather Belt",
    slug: `${TEST_PREFIX}-leather-belt`,
    category: category._id,
    variants: [{ sku: `${TEST_PREFIX}-SKU-B`, size: "L", stock: 4, price: 400, mrp: 500 }],
  });
  createdIds.products.push(prodA._id, prodB._id);

  const address = await Address.create({
    user: customer._id,
    fullName: "Kampala Shopper",
    mobileNumber: "+256772000001",
    pincode: "256003",
    addressLine: "Plot 22 Kololo",
    city: "Kampala",
    state: "Central",
    country: "Uganda",
    coordinates: { latitude: 0.3264, longitude: 32.5947 },
  });
  createdIds.addresses.push(address._id);

  await Cart.create({
    user: customer._id,
    items: [
      { product: prodA._id, variantSku: `${TEST_PREFIX}-SKU-A`, quantity: 1 },
      { product: prodB._id, variantSku: `${TEST_PREFIX}-SKU-B`, quantity: 1 },
    ],
  });

  const order = await buildOrderFromCart(customer._id, {
    addressId: address._id,
    paymentMethod: "cod",
  });
  createdIds.orders.push(order._id);

  const shipments = await Shipment.find({ order: order._id }).sort("shipmentNumber");
  assert.equal(shipments.length, 2);
  createdIds.shipments.push(...shipments.map((s) => s._id));

  const shipmentA = shipments.find((s) => String(s.seller) === String(sellerA._id));
  const shipmentB = shipments.find((s) => String(s.seller) === String(sellerB._id));
  assert.ok(shipmentA && shipmentB);
  assert.equal(shipmentA.codAmount + shipmentB.codAmount, order.total);
  assert.equal(shipmentA.deliveryAddress.coordinates.latitude, 0.3264);

  // Mock Tookan API via global fetch
  const origFetch = globalThis.fetch;
  const prevTookan = { ...appConfig.tookan };
  appConfig.tookan.enabled = true;
  appConfig.tookan.apiKey = "test_tookan_api_key";

  let createCalls = 0;
  let cancelCalls = 0;
  let failOnce = true;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/get_job_details_by_order_id")) {
      return new Response(JSON.stringify({ status: 200, message: "Successful", data: [] }), {
        status: 200,
      });
    }
    if (u.endsWith("/create_multiple_tasks")) {
      createCalls++;
      if (failOnce) {
        failOnce = false;
        return new Response(JSON.stringify({ status: 500, message: "Tookan temp error" }), {
          status: 500,
        });
      }
      return new Response(
        JSON.stringify({
          status: 200,
          message: "Successful",
          data: {
            pickups: [
              {
                job_id: 910001,
                job_hash: "phash1",
                job_token: "rel_910001",
                result_tracking_link: "https://tookan.example/pu/1",
              },
            ],
            deliveries: [
              {
                job_id: 910002,
                job_hash: "dhash1",
                job_token: "rel_910001",
                result_tracking_link: "https://tookan.example/dl/1",
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    if (u.endsWith("/cancel_task")) {
      cancelCalls++;
      return new Response(JSON.stringify({ status: 200, message: "Successful", data: {} }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ status: 200, data: {} }), { status: 200 });
  };

  try {
    // 1. First dispatch attempt fails with 500 -> should enqueue DeliveryOutbox
    shipmentA.status = "packed";
    await shipmentA.save();

    await assert.rejects(
      async () => dispatchShipmentToTookan(shipmentA._id),
      /Tookan temp error/
    );

    const outboxJob = await DeliveryOutbox.findOne({ shipment: shipmentA._id });
    assert.ok(outboxJob);
    outboxJob.nextRetryAt = new Date(Date.now() - 1000);
    await outboxJob.save();

    // 2. Outbox processor retries and succeeds
    const outboxRes = await processDeliveryOutbox(5);
    assert.equal(outboxRes.processed, 1);

    const syncedA = await Shipment.findById(shipmentA._id);
    assert.equal(syncedA.tookan.pickupJobId, 910001);
    assert.equal(syncedA.tookan.deliveryJobId, 910002);
    assert.equal(syncedA.status, "awaiting_assignment");

    // 3. Re-dispatching must be idempotent (no second create_multiple_tasks call)
    const beforeCalls = createCalls;
    const dupDispatch = await dispatchShipmentToTookan(shipmentA._id);
    assert.equal(dupDispatch.alreadyCreated, true);
    assert.equal(createCalls, beforeCalls);

    // 4. Webhooks: pickup leg completed -> picked_up (order partially_shipped)
    await handleTookanWebhook({
      job_id: 910001,
      job_status: 2,
      job_state: "Successful",
      fleet_id: 55,
      fleet_name: "Rider Kato",
      task_history: [{ id: 1001, type: "state_changed" }],
    });

    let updatedA = await Shipment.findById(shipmentA._id);
    assert.equal(updatedA.status, "picked_up");

    // Duplicate webhook ignored
    const dupWebhook = await handleTookanWebhook({
      job_id: 910001,
      job_status: 2,
      job_state: "Successful",
      fleet_id: 55,
      fleet_name: "Rider Kato",
      task_history: [{ id: 1001, type: "state_changed" }],
    });
    assert.equal(dupWebhook.body.duplicate, true);

    // Delivery leg: out_for_delivery -> stale Assigned (0) ignored -> Delivered (2) with POD
    await handleTookanWebhook({
      job_id: 910002,
      job_status: 1,
      job_state: "Started",
      fleet_id: 55,
      fleet_name: "Rider Kato",
      task_history: [{ id: 1002, type: "state_changed" }],
    });
    const staleRes = await handleTookanWebhook({
      job_id: 910002,
      job_status: 0,
      job_state: "Assigned",
      task_history: [{ id: 1003, type: "state_changed" }],
    });
    assert.equal(staleRes.body.applied, false);

    await handleTookanWebhook({
      job_id: 910002,
      job_status: 2,
      job_state: "Successful",
      sign_image: "https://tookan.s3.amazonaws.com/sig1.png",
      task_history: [
        { id: 1004, type: "image_added", description: "https://tookan.s3.amazonaws.com/img1.jpg" },
      ],
    });

    updatedA = await Shipment.findById(shipmentA._id);
    assert.equal(updatedA.status, "delivered");
    assert.equal(updatedA.codCollected, true);
    assert.equal(updatedA.pod.signatureUrl, "https://tookan.s3.amazonaws.com/sig1.png");
    assert.deepEqual(updatedA.pod.imageUrls, ["https://tookan.s3.amazonaws.com/img1.jpg"]);

    // 5. Seller B rejects Shipment B -> stock restored, parent becomes partially_delivered
    const prodBBefore = await Product.findById(prodB._id);
    assert.equal(prodBBefore.variants[0].stock, 3);

    await rejectSellerShipment(sellerB._id, order._id, shipmentB._id, {
      reason: "Out of stock",
    });

    const prodBAfter = await Product.findById(prodB._id);
    assert.equal(prodBAfter.variants[0].stock, 4);

    const finalOrder = await Order.findById(order._id);
    assert.equal(finalOrder.orderStatus, "partially_delivered");

    // Verify refund calculation helper
    const refundCalc = calculateShipmentRefundAmount(
      { total: 1000, subtotal: 1000, discount: 0, shippingFee: 0, refundedAmount: 0 },
      shipmentB,
      [updatedA, shipmentB]
    );
    assert.equal(refundCalc, 400);
    assert.equal(cancelCalls, 0); // shipmentB never had Tookan tasks
  } finally {
    globalThis.fetch = origFetch;
    Object.assign(appConfig.tookan, prevTookan);
  }
});

test("dispatchShipmentToTookan hydrates empty pickupAddress from live seller profile and surfaces clear error if still missing", async () => {
  const prevTookan = { ...appConfig.tookan };
  const origFetch = globalThis.fetch;

  appConfig.tookan.enabled = true;
  appConfig.tookan.apiKey = "test_api_key";
  appConfig.tookan.baseUrl = "https://tookan.mock.local/v2";

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/create_multiple_tasks")) {
      return new Response(
        JSON.stringify({
          status: 200,
          message: "Successful",
          data: {
            pickups: [{ job_id: 920001, job_hash: "pu_h", job_token: "rel_920001" }],
            deliveries: [{ job_id: 920002, job_hash: "dl_h", job_token: "rel_920001" }],
          },
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ status: 200, data: {} }), { status: 200 });
  };

  try {
    const suffix = Date.now();
    const customer = await User.create({
      name: "Buyer",
      email: `buyer-addr-${suffix}@test.local`,
      mobileNumber: `+256700${String(suffix).slice(-6)}`,
      role: "customer",
    });
    const sellerUser = await User.create({
      name: "Seller Owner",
      email: `seller-addr-${suffix}@test.local`,
      mobileNumber: `+256701${String(suffix).slice(-6)}`,
      role: "seller",
    });
    createdIds.users.push(customer._id, sellerUser._id);

    const seller = await Seller.create({
      user: sellerUser._id,
      storeName: `Empty Addr Store ${suffix}`,
      storeSlug: `empty-addr-${suffix}`,
      nationalId: `NIN-ADDR-${suffix}`,
      address: { addressLine: "", city: "", state: "", country: "", pincode: "" },
      bankDetails: {
        accountHolderName: "Seller",
        accountNumber: "111",
        ifscCode: "BANK1",
      },
      approvalStatus: "Approved",
    });
    createdIds.sellers.push(seller._id);

    const order = await Order.create({
      user: customer._id,
      orderNumber: `NC-ADDR-${suffix}`,
      items: [],
      paymentMethod: "cod",
      subtotal: 5000,
      total: 5000,
      shippingAddress: {
        fullName: "Buyer",
        mobileNumber: "0700000000",
        addressLine: "Plot 10",
        city: "Kampala",
        country: "Uganda",
        pincode: "256001",
      },
    });
    createdIds.orders.push(order._id);

    const shipment = await Shipment.create({
      shipmentNumber: `NC-ADDR-${suffix}-S1`,
      order: order._id,
      seller: seller._id,
      status: "packed",
      pickupAddress: { storeName: seller.storeName, addressLine: "", city: "" },
      deliveryAddress: order.shippingAddress,
    });
    createdIds.shipments.push(shipment._id);

    await assert.rejects(
      async () => dispatchShipmentToTookan(shipment._id),
      /Seller pickup address is missing/
    );

    seller.address = {
      addressLine: "Plot 42 Kampala Rd",
      city: "Kampala",
      state: "Central",
      country: "Uganda",
      pincode: "256001",
    };
    await seller.save();

    const result = await dispatchShipmentToTookan(shipment._id);
    assert.equal(result.created, true);

    const updated = await Shipment.findById(shipment._id);
    assert.equal(updated.pickupAddress.addressLine, "Plot 42 Kampala Rd");
    assert.equal(updated.pickupAddress.city, "Kampala");
    assert.equal(updated.tookan.pickupJobId, 920001);
    assert.equal(updated.tookan.deliveryJobId, 920002);
  } finally {
    globalThis.fetch = origFetch;
    Object.assign(appConfig.tookan, prevTookan);
  }
});

test("checkDeliveryServiceability evaluates Tookan regions & active fleets accurately", async () => {
  const prevTookan = { ...appConfig.tookan };
  const origFetch = globalThis.fetch;

  appConfig.tookan.enabled = true;
  appConfig.tookan.apiKey = "test_api_key";
  appConfig.tookan.baseUrl = "https://tookan.mock.local/v2";
  clearServiceabilityCache();

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/view_teams")) {
      return new Response(
        JSON.stringify({
          status: 200,
          data: [{ team_id: 1699625, user_id: 1719130, team_name: "Nabugabo" }],
        }),
        { status: 200 }
      );
    }
    if (u.endsWith("/view_regions")) {
      return new Response(
        JSON.stringify({
          status: 200,
          data: [
            {
              region_id: 55581,
              region_name: "Nabugabo",
              region_description: "Uganda",
              region_data: [
                { x: -1.2, y: 29.5 },
                { x: -1.2, y: 35.0 },
                { x: 4.2, y: 35.0 },
                { x: 4.2, y: 29.5 },
              ],
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.endsWith("/get_all_fleets")) {
      return new Response(
        JSON.stringify({
          status: 200,
          data: [
            { fleet_id: 1, is_active: 1, is_available: 1, latitude: 0.32, longitude: 32.6 },
            { fleet_id: 2, is_active: 1, is_available: 0, latitude: 0.34, longitude: 32.58 },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("nominatim.openstreetmap.org")) {
      return new Response(
        JSON.stringify([
          { lat: "20.84", lon: "85.20", display_name: "Angul, 759125, India" },
        ]),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ status: 200, data: {} }), { status: 200 });
  };

  try {
    const inside = await checkDeliveryServiceability({ query: "Ntinda" });
    assert.equal(inside.serviceable, true);
    assert.equal(inside.source, "tookan");
    assert.equal(inside.regionName, "Nabugabo");
    assert.equal(inside.activeRiders, 2);
    assert.equal(inside.deliveryType, "Express Dispatch");

    const outside = await checkDeliveryServiceability({ query: "759125" });
    assert.equal(outside.serviceable, false);
    assert.equal(outside.source, "tookan");
    assert.match(outside.message, /Outside active Tookan delivery zone/);
  } finally {
    clearServiceabilityCache();
    globalThis.fetch = origFetch;
    Object.assign(appConfig.tookan, prevTookan);
  }
});
