import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { connectDB } from "../src/config/database.js";
import { appConfig } from "../src/config/index.js";
import User from "../src/models/User.js";
import Seller from "../src/models/Seller.js";
import Coupon from "../src/models/Coupon.js";
import Order from "../src/models/Order.js";
import Shipment from "../src/models/Shipment.js";
import SellerLedgerEntry from "../src/models/SellerLedgerEntry.js";
import Payout from "../src/models/Payout.js";
import {
  recordShipmentDeliveredEarning,
  recordShipmentReturnClawback,
  markShipmentCodSettled,
  processMatureLedgerEntries,
  executeSellerPayout,
  getSellerEarnings,
} from "../src/services/payout.service.js";
import { handleFlutterwaveWebhook } from "../src/services/payment.service.js";

const createdIds = {
  users: [],
  sellers: [],
  coupons: [],
  orders: [],
  shipments: [],
  ledger: [],
  payouts: [],
};

test.before(async () => {
  await connectDB();
});

test.after(async () => {
  if (createdIds.payouts.length)
    await Payout.deleteMany({ _id: { $in: createdIds.payouts } });
  if (createdIds.ledger.length)
    await SellerLedgerEntry.deleteMany({ _id: { $in: createdIds.ledger } });
  if (createdIds.shipments.length)
    await Shipment.deleteMany({ _id: { $in: createdIds.shipments } });
  if (createdIds.orders.length)
    await Order.deleteMany({ _id: { $in: createdIds.orders } });
  if (createdIds.coupons.length)
    await Coupon.deleteMany({ _id: { $in: createdIds.coupons } });
  if (createdIds.sellers.length)
    await Seller.deleteMany({ _id: { $in: createdIds.sellers } });
  if (createdIds.users.length)
    await User.deleteMany({ _id: { $in: createdIds.users } });
  await mongoose.disconnect();
});

test("seller payout lifecycle: accrual, hold, COD remittance, Flutterwave transfer webhook & failure release, and return clawback", async () => {
  const prevFlw = { ...appConfig.flutterwave };
  const prevPayout = { ...appConfig.payout };
  const origFetch = globalThis.fetch;

  appConfig.flutterwave.publicKey = "FLWPUBK_TEST-mock";
  appConfig.flutterwave.secretKey = "FLWSECK_TEST-mock";
  appConfig.payout.holdDays = 7;
  appConfig.payout.feeBearer = "platform";
  appConfig.payout.minAmount = 10000;
  appConfig.payout.requireCodRemittance = true;

  let transferAttempts = 0;

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("/v3/balances")) {
      return new Response(
        JSON.stringify({
          status: "success",
          data: [{ currency: "UGX", available_balance: 500000, ledger_balance: 500000 }],
        }),
        { status: 200 }
      );
    }
    if (u.includes("/v3/transfers/fee")) {
      return new Response(
        JSON.stringify({ status: "success", data: [{ fee: 500, currency: "UGX" }] }),
        { status: 200 }
      );
    }
    if (u.endsWith("/v3/transfers") && opts.method === "POST") {
      transferAttempts += 1;
      const body = JSON.parse(opts.body || "{}");
      assert.equal(body.account_bank, "MTN");
      assert.equal(body.account_number, "256771234567");
      assert.equal(body.currency, "UGX");
      return new Response(
        JSON.stringify({
          status: "success",
          message: "Transfer Queued Successfully",
          data: {
            id: 77000 + transferAttempts,
            reference: body.reference,
            status: "NEW",
            amount: body.amount,
            fee: 500,
            currency: "UGX",
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes("/v3/transfers/77001")) {
      return new Response(
        JSON.stringify({
          status: "success",
          data: {
            id: 77001,
            status: "FAILED",
            complete_message: "Insufficient recipient limit",
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes("/v3/transfers/77002")) {
      return new Response(
        JSON.stringify({
          status: "success",
          data: {
            id: 77002,
            status: "SUCCESSFUL",
            complete_message: "Transfer completed successfully",
            fee: 500,
          },
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ status: "success", data: {} }), { status: 200 });
  };

  try {
    const suffix = Date.now();
    const admin = await User.create({
      name: "Admin",
      email: `admin-pay-${suffix}@test.local`,
      mobileNumber: `+256702${String(suffix).slice(-6)}`,
      role: "admin",
    });
    const buyer = await User.create({
      name: "Buyer",
      email: `buyer-pay-${suffix}@test.local`,
      mobileNumber: `+256703${String(suffix).slice(-6)}`,
      role: "customer",
    });
    const sellerUser = await User.create({
      name: "Merchant",
      email: `seller-pay-${suffix}@test.local`,
      mobileNumber: `+256704${String(suffix).slice(-6)}`,
      role: "seller",
    });
    createdIds.users.push(admin._id, buyer._id, sellerUser._id);

    const seller = await Seller.create({
      user: sellerUser._id,
      storeName: `Kampala Pay Store ${suffix}`,
      storeSlug: `kampala-pay-${suffix}`,
      nationalId: `NIN-PAY-${suffix}`,
      commissionRate: 10,
      address: { addressLine: "Plot 12", city: "Kampala", country: "Uganda" },
      payoutProfile: {
        method: "mobile_money",
        currency: "UGX",
        network: "MTN",
        phoneNumber: "256771234567",
        accountHolderName: "Merchant Kampala",
      },
      approvalStatus: "Approved",
    });
    createdIds.sellers.push(seller._id);

    const sellerCoupon = await Coupon.create({
      code: `SPONSOR${suffix}`,
      discountType: "flat",
      discountValue: 5000,
      sponsoredBy: "seller",
      seller: seller._id,
    });
    createdIds.coupons.push(sellerCoupon._id);

    // 1. Online paid card order with seller-sponsored coupon (50,000 gross - 5,000 coupon = 45,000 netSales; 10% commission = 4,500; net = 40,500)
    const cardOrder = await Order.create({
      user: buyer._id,
      orderNumber: `NC-PAY-CARD-${suffix}`,
      items: [],
      paymentMethod: "card",
      paymentStatus: "paid",
      subtotal: 50000,
      discount: 5000,
      total: 45000,
      couponCode: sellerCoupon.code,
    });
    createdIds.orders.push(cardOrder._id);

    const cardShip = await Shipment.create({
      shipmentNumber: `NC-PAY-CARD-${suffix}-S1`,
      order: cardOrder._id,
      seller: seller._id,
      type: "forward",
      status: "delivered",
      itemsSubtotal: 50000,
      deliveredAt: new Date(Date.now() - 8 * 86_400_000), // 8 days ago -> matured
    });
    createdIds.shipments.push(cardShip._id);

    const entry1 = await recordShipmentDeliveredEarning(cardShip._id);
    assert.ok(entry1);
    createdIds.ledger.push(entry1._id);
    assert.equal(entry1.grossAmount, 50000);
    assert.equal(entry1.couponDeduction, 5000);
    assert.equal(entry1.commissionAmount, 4500);
    assert.equal(entry1.netAmount, 40500);
    assert.equal(entry1.status, "available");

    // Idempotent duplicate check
    const dupEntry = await recordShipmentDeliveredEarning(cardShip._id);
    assert.equal(String(dupEntry._id), String(entry1._id));

    // 2. COD order delivered 10 days ago, but COD cash NOT yet settled -> stays pending_hold
    const codOrder = await Order.create({
      user: buyer._id,
      orderNumber: `NC-PAY-COD-${suffix}`,
      items: [],
      paymentMethod: "cod",
      paymentStatus: "pending",
      subtotal: 20000,
      total: 20000,
    });
    createdIds.orders.push(codOrder._id);

    const codShip = await Shipment.create({
      shipmentNumber: `NC-PAY-COD-${suffix}-S1`,
      order: codOrder._id,
      seller: seller._id,
      type: "forward",
      status: "delivered",
      itemsSubtotal: 20000,
      codAmount: 20000,
      codCollected: true,
      codSettled: false,
      deliveredAt: new Date(Date.now() - 10 * 86_400_000),
    });
    createdIds.shipments.push(codShip._id);

    const entry2 = await recordShipmentDeliveredEarning(codShip._id);
    createdIds.ledger.push(entry2._id);
    assert.equal(entry2.status, "pending_hold");
    assert.equal(entry2.codSettled, false);

    await processMatureLedgerEntries();
    const stillHeld = await SellerLedgerEntry.findById(entry2._id);
    assert.equal(stillHeld.status, "pending_hold");

    // Admin settles COD cash -> entry2 unlocks immediately
    await markShipmentCodSettled(codShip._id, admin._id, { note: "Rider remitted" });
    const unlockedCod = await SellerLedgerEntry.findById(entry2._id);
    assert.equal(unlockedCod.status, "available");
    assert.equal(unlockedCod.netAmount, 18000); // 20,000 - 10% = 18,000

    // 3. Execute Flutterwave payout (40,500 + 18,000 = 58,500) -> transfer 77001 processing
    const res1 = await executeSellerPayout(seller._id, { adminUserId: admin._id });
    createdIds.payouts.push(res1.payout._id);
    assert.equal(res1.payout.netAmount, 58500);
    assert.equal(res1.payout.status, "processing");

    // Simulate transfer.completed FAILED webhook -> releases entries back to available!
    await handleFlutterwaveWebhook({
      id: `wh-fail-${suffix}`,
      event: "transfer.completed",
      data: {
        id: 77001,
        reference: res1.payout.flutterwave.reference,
        status: "FAILED",
        complete_message: "Insufficient recipient limit",
      },
    });

    const failedPayout = await Payout.findById(res1.payout._id);
    assert.equal(failedPayout.status, "failed");
    const releasedEntry1 = await SellerLedgerEntry.findById(entry1._id);
    assert.equal(releasedEntry1.status, "available");

    // 4. Execute second payout -> transfer 77002 succeeds via webhook
    const res2 = await executeSellerPayout(seller._id, { adminUserId: admin._id });
    createdIds.payouts.push(res2.payout._id);
    assert.equal(res2.payout.netAmount, 58500);

    await handleFlutterwaveWebhook({
      id: `wh-ok-${suffix}`,
      event: "transfer.completed",
      data: {
        id: 77002,
        reference: res2.payout.flutterwave.reference,
        status: "SUCCESSFUL",
        complete_message: "Transfer completed successfully",
        fee: 500,
      },
    });

    const paidPayout = await Payout.findById(res2.payout._id);
    assert.equal(paidPayout.status, "paid");

    // 5. Return clawback on already-paid codShip -> negative return_clawback created (-18,000)
    const clawback = await recordShipmentReturnClawback(codShip._id, "Customer returned");
    createdIds.ledger.push(clawback._id);
    assert.equal(clawback.type, "return_clawback");
    assert.equal(clawback.netAmount, -18000);

    const sellerStats = await getSellerEarnings(seller._id);
    assert.equal(sellerStats.earnings.paidAmount, 58500);
    assert.equal(sellerStats.earnings.availableAmount, -18000);
  } finally {
    globalThis.fetch = origFetch;
    Object.assign(appConfig.flutterwave, prevFlw);
    Object.assign(appConfig.payout, prevPayout);
  }
});
