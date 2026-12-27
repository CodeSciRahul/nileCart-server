import crypto from "crypto";
import mongoose from "mongoose";
import { appConfig } from "../config/index.js";
import * as SellerRepository from "../repositories/seller.repository.js";
import * as OrderRepository from "../repositories/order.repository.js";
import * as ShipmentRepository from "../repositories/shipment.repository.js";
import * as CouponRepository from "../repositories/coupon.repository.js";
import * as SellerLedgerRepository from "../repositories/sellerLedger.repository.js";
import * as PayoutRepository from "../repositories/payout.repository.js";
import * as FlutterwaveService from "./flutterwave.service.js";
import * as PaymentEmail from "./paymentEmail.service.js";
import { createError } from "../utils/AppError.js";

const unwrapFlwData = (res) =>
  res && typeof res === "object" && !Array.isArray(res) && "data" in res
    ? res.data
    : res;

const generatePayoutNumber = () => {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `PAY-${ts}-${rand}`;
};

const normalizeUgandaMsisdn = (raw) => {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("256")) return digits;
  if (digits.startsWith("0") && digits.length >= 10) return `256${digits.slice(1)}`;
  if (digits.length === 9 && digits.startsWith("7")) return `256${digits}`;
  return digits;
};

/**
 * Resolve normalized payout destination from `seller.payoutProfile` (preferred)
 * or legacy `seller.bankDetails`.
 */
export const resolveSellerPayoutDestination = (seller) => {
  const profile = seller?.payoutProfile;
  const legacy = seller?.bankDetails;

  if (profile?.method === "mobile_money" && profile?.network && profile?.phoneNumber) {
    const phone = normalizeUgandaMsisdn(profile.phoneNumber);
    const network = String(profile.network).toUpperCase().trim();
    return {
      valid: Boolean(phone && ["MTN", "AIRTEL"].includes(network)),
      method: "mobile_money",
      currency: "UGX",
      network,
      phoneNumber: phone,
      accountBank: network,
      accountNumber: phone,
      accountHolderName:
        profile.accountHolderName || legacy?.accountHolderName || seller.storeName,
    };
  }

  const bankCode = profile?.bankCode || legacy?.ifscCode || "";
  const accountNumber = profile?.accountNumber || legacy?.accountNumber || "";
  const accountHolderName =
    profile?.accountHolderName || legacy?.accountHolderName || seller?.storeName || "";

  if (bankCode && accountNumber) {
    return {
      valid: true,
      method: "bank",
      currency: "UGX",
      bankCode: String(bankCode).trim(),
      bankName: profile?.bankName || "",
      branchCode: profile?.branchCode || "",
      branchName: profile?.branchName || "",
      accountBank: String(bankCode).trim(),
      accountNumber: String(accountNumber).trim(),
      accountHolderName,
    };
  }

  return {
    valid: false,
    method: profile?.method || "mobile_money",
    currency: "UGX",
    accountHolderName,
  };
};

/**
 * Accrue seller earnings when a forward shipment is marked `delivered`.
 * Idempotent on `(shipment, "shipment_earning")`.
 */
export const recordShipmentDeliveredEarning = async (shipmentIdOrDoc) => {
  const shipment =
    typeof shipmentIdOrDoc === "string" || shipmentIdOrDoc instanceof mongoose.Types.ObjectId
      ? await ShipmentRepository.findById(shipmentIdOrDoc)
      : shipmentIdOrDoc;

  if (!shipment || shipment.type !== "forward" || shipment.status !== "delivered") {
    return null;
  }

  const existing = await SellerLedgerRepository.findOne({
    shipment: shipment._id,
    type: "shipment_earning",
  });
  if (existing) {
    return existing;
  }

  const [order, seller] = await Promise.all([
    OrderRepository.findById(shipment.order),
    SellerRepository.findById(shipment.seller),
  ]);

  if (!order || !seller) return null;
  if (order.paymentMethod === "card" && order.paymentStatus !== "paid") {
    return null;
  }

  const grossAmount = Math.max(0, Math.round(Number(shipment.itemsSubtotal || 0)));
  let couponDeduction = 0;

  if (order.couponCode && Number(order.discount || 0) > 0 && Number(order.subtotal || 0) > 0) {
    const coupon = await CouponRepository.findOne({
      code: String(order.couponCode).toUpperCase(),
    });
    const isSellerSponsored =
      coupon?.sponsoredBy === "seller" &&
      (!coupon.seller || String(coupon.seller) === String(seller._id));
    if (isSellerSponsored) {
      couponDeduction = Math.round(
        Number(order.discount) * (grossAmount / Number(order.subtotal))
      );
    }
  }

  const netSales = Math.max(0, grossAmount - couponDeduction);
  const commissionRate = Math.max(0, Math.min(100, Number(seller.commissionRate || 0)));
  const commissionAmount = Math.round((netSales * commissionRate) / 100);
  const netAmount = Math.max(0, netSales - commissionAmount);

  const holdDays = Math.max(0, Number(appConfig.payout?.holdDays ?? 7));
  const deliveredAt = shipment.deliveredAt ? new Date(shipment.deliveredAt) : new Date();
  const availableAt = new Date(deliveredAt.getTime() + holdDays * 86_400_000);

  const isCod = order.paymentMethod === "cod";
  const codSettled = isCod
    ? Boolean(shipment.codSettled) || !appConfig.payout?.requireCodRemittance
    : true;

  const isImmediatelyAvailable = codSettled && availableAt <= new Date();

  try {
    return await SellerLedgerRepository.create({
      seller: seller._id,
      order: order._id,
      shipment: shipment._id,
      type: "shipment_earning",
      paymentMethod: order.paymentMethod || "cod",
      codSettled,
      grossAmount,
      couponDeduction,
      commissionRate,
      commissionAmount,
      netAmount,
      currency: "UGX",
      status: isImmediatelyAvailable ? "available" : "pending_hold",
      availableAt,
      note: `Order ${order.orderNumber} · Shipment ${shipment.shipmentNumber}`,
    });
  } catch (err) {
    if (err?.code === 11000) {
      return SellerLedgerRepository.findOne({
        shipment: shipment._id,
        type: "shipment_earning",
      });
    }
    throw err;
  }
};

/**
 * Reverse or claw back a shipment's earning when a return is completed.
 */
export const recordShipmentReturnClawback = async (forwardShipmentIdOrDoc, reason) => {
  const forwardShipmentId =
    forwardShipmentIdOrDoc?._id || forwardShipmentIdOrDoc;
  if (!forwardShipmentId) return null;

  const original = await SellerLedgerRepository.findOne({
    shipment: forwardShipmentId,
    type: "shipment_earning",
  });
  if (!original || original.status === "reversed") {
    return original;
  }

  if (original.status === "pending_hold" || original.status === "available") {
    original.status = "reversed";
    original.note = `${original.note || ""} · Reversed (${reason || "returned"})`.trim();
    await original.save();
    return original;
  }

  // Already locked or paid out -> add negative clawback entry for future settlement
  try {
    return await SellerLedgerRepository.create({
      seller: original.seller,
      order: original.order,
      shipment: original.shipment,
      type: "return_clawback",
      paymentMethod: original.paymentMethod,
      codSettled: true,
      grossAmount: -Math.abs(original.grossAmount || 0),
      couponDeduction: 0,
      commissionRate: original.commissionRate,
      commissionAmount: -Math.abs(original.commissionAmount || 0),
      netAmount: -Math.abs(original.netAmount || 0),
      currency: "UGX",
      status: "available",
      availableAt: new Date(),
      note: `Return clawback (${reason || "returned"})`,
    });
  } catch (err) {
    if (err?.code === 11000) {
      return SellerLedgerRepository.findOne({
        shipment: forwardShipmentId,
        type: "return_clawback",
      });
    }
    throw err;
  }
};

/**
 * Admin action: confirm COD cash collected by courier has been remitted.
 */
export const markShipmentCodSettled = async (
  shipmentId,
  adminUserId,
  { note } = {}
) => {
  const shipment = await ShipmentRepository.findById(shipmentId);
  if (!shipment) throw createError("Shipment not found", 404);
  if (shipment.type !== "forward") {
    throw createError("Only forward shipments support COD settlement", 400);
  }
  if (!shipment.codAmount || shipment.codAmount <= 0) {
    throw createError("This shipment does not have a COD amount", 400);
  }
  if (shipment.status !== "delivered") {
    throw createError("Shipment must be delivered before settling COD cash", 400);
  }

  shipment.codCollected = true;
  shipment.codSettled = true;
  shipment.codSettledAt = new Date();
  shipment.codSettledBy = adminUserId;
  if (note) shipment.codRemittanceNote = String(note).trim();
  shipment.statusHistory.push({
    status: shipment.status,
    note: note ? `COD remitted: ${note}` : "COD cash settled with platform",
    source: "admin",
  });
  await shipment.save();

  const entry = await recordShipmentDeliveredEarning(shipment);
  if (entry) {
    entry.codSettled = true;
    if (entry.status === "pending_hold" && entry.availableAt <= new Date()) {
      entry.status = "available";
    }
    await entry.save();
  }

  return { shipment, ledgerEntry: entry };
};

/**
 * Unlock matured hold entries (`pending_hold` -> `available`) and
 * reconcile stale `processing` Flutterwave transfers.
 */
export const processMatureLedgerEntries = async () => {
  const now = new Date();
  const matured = await SellerLedgerRepository.updateMany(
    {
      status: "pending_hold",
      codSettled: true,
      availableAt: { $lte: now },
    },
    { $set: { status: "available" } }
  );

  let reconciledTransfers = 0;
  if (FlutterwaveService.getFlutterwaveCapabilities().v3) {
    const staleCutoff = new Date(now.getTime() - 2 * 60_000);
    const processingPayouts = await PayoutRepository.find({
      mode: "flutterwave",
      status: "processing",
      "flutterwave.transferId": { $exists: true, $ne: null },
      updatedAt: { $lte: staleCutoff },
    }).limit(25);

    for (const payout of processingPayouts) {
      try {
        const res = await FlutterwaveService.getTransfer(payout.flutterwave.transferId);
        const data = unwrapFlwData(res);
        if (data && typeof data === "object") {
          await applyTransferOutcome(payout, data);
          reconciledTransfers += 1;
        }
      } catch (err) {
        console.warn(
          `[payout] Reconcile transfer ${payout.payoutNumber} warn:`,
          err.message
        );
      }
    }
  }

  return {
    unlockedCount: matured.modifiedCount || 0,
    reconciledTransfers,
  };
};

const finalizePaidPayout = async (payout, seller) => {
  await SellerLedgerRepository.updateMany(
    { _id: { $in: payout.ledgerEntries }, status: "locked" },
    { $set: { status: "paid", payout: payout._id } }
  );

  const periodLabel = `Through ${new Date().toISOString().slice(0, 10)}`;
  const last4 =
    payout.destination?.accountNumber?.slice(-4) ||
    payout.destination?.phoneNumber?.slice(-4);

  if (seller) {
    await PaymentEmail.notifySellerPayout(seller, {
      period: periodLabel,
      payoutAmount: payout.netAmount,
      payoutDate: payout.paidAt || new Date(),
      bankLast4: last4,
      currency: payout.currency || "UGX",
    });
    await PaymentEmail.notifyCommissionStatement(seller, {
      period: periodLabel,
      grossSales: payout.grossAmount,
      commissionAmount: payout.commissionAmount,
      netPayout: payout.netAmount,
      currency: payout.currency || "UGX",
    });
  }
};

const releaseFailedPayout = async (payout, seller, failureReason) => {
  await SellerLedgerRepository.updateMany(
    { _id: { $in: payout.ledgerEntries }, status: "locked" },
    { $set: { status: "available" }, $unset: { payout: "" } }
  );

  if (seller) {
    await PaymentEmail.notifyPayoutFailed(seller, {
      period: payout.payoutNumber,
      payoutAmount: payout.netAmount,
      failureReason,
      currency: payout.currency || "UGX",
    });
  }
};

export const applyTransferOutcome = async (payoutDoc, transferData = {}) => {
  const payout =
    payoutDoc instanceof mongoose.Model
      ? payoutDoc
      : await PayoutRepository.findById(payoutDoc);
  if (!payout) return null;

  if (["paid", "cancelled"].includes(payout.status)) {
    return payout;
  }

  const rawStatus = String(transferData.status || "").toUpperCase();
  const seller = await SellerRepository.findById(payout.seller).populate(
    "user",
    "name email"
  );

  payout.flutterwave = {
    ...(payout.flutterwave || {}),
    transferId:
      transferData.id != null
        ? String(transferData.id)
        : payout.flutterwave?.transferId,
    reference: transferData.reference || payout.flutterwave?.reference,
    status: rawStatus || payout.flutterwave?.status,
    completeMessage:
      transferData.complete_message || payout.flutterwave?.completeMessage,
    fee:
      transferData.fee != null
        ? Number(transferData.fee)
        : payout.flutterwave?.fee,
    raw: transferData,
  };

  if (rawStatus === "SUCCESSFUL") {
    payout.status = "paid";
    payout.paidAt = new Date();
    payout.flutterwave.completedAt = new Date();
    payout.failureReason = undefined;
    await payout.save();
    await finalizePaidPayout(payout, seller);
    return payout;
  }

  if (rawStatus === "FAILED") {
    const reason =
      transferData.complete_message ||
      transferData.message ||
      "Flutterwave transfer failed";
    payout.status = "failed";
    payout.failureReason = reason;
    payout.flutterwave.completedAt = new Date();
    await payout.save();
    await releaseFailedPayout(payout, seller, reason);
    return payout;
  }

  // Still NEW / PENDING
  payout.status = "processing";
  await payout.save();
  return payout;
};

export const handleTransferWebhook = async (payload = {}) => {
  const data = payload?.data || {};
  const transferId = data.id != null ? String(data.id) : undefined;
  const reference = data.reference;

  const payout = await PayoutRepository.findOne({
    $or: [
      ...(transferId ? [{ "flutterwave.transferId": transferId }] : []),
      ...(reference ? [{ "flutterwave.reference": reference }] : []),
    ],
  });

  if (!payout) {
    return { received: true, payoutFound: false };
  }

  let verifiedData = data;
  if (transferId && FlutterwaveService.getFlutterwaveCapabilities().v3) {
    try {
      const verifyRes = await FlutterwaveService.getTransfer(transferId);
      const unwrapped = unwrapFlwData(verifyRes);
      if (unwrapped && typeof unwrapped === "object") verifiedData = unwrapped;
    } catch (err) {
      console.warn("[payout webhook] verifyTransfer fallback:", err.message);
    }
  }

  const updated = await applyTransferOutcome(payout, verifiedData);
  return {
    received: true,
    handled: true,
    payoutId: String(updated._id),
    status: updated.status,
  };
};

const quoteTransferFee = async (amount, method) => {
  if (!FlutterwaveService.getFlutterwaveCapabilities().v3 || amount <= 0) {
    return 0;
  }
  try {
    const type = method === "mobile_money" ? "mobilemoney" : "account";
    const res = await FlutterwaveService.getTransferFee({
      amount,
      currency: "UGX",
      type,
    });
    const unwrapped = unwrapFlwData(res);
    const first = Array.isArray(unwrapped) ? unwrapped[0] : unwrapped;
    const fee = Number(first?.fee || 0);
    return Number.isFinite(fee) ? Math.max(0, Math.round(fee)) : 0;
  } catch {
    return 0;
  }
};

const getUgxWalletBalance = async () => {
  if (!FlutterwaveService.getFlutterwaveCapabilities().v3) return null;
  try {
    const res = await FlutterwaveService.fetchWalletBalances();
    const unwrapped = unwrapFlwData(res);
    const list = Array.isArray(unwrapped) ? unwrapped : [];
    const ugx = list.find((b) => String(b.currency).toUpperCase() === "UGX");
    return ugx || null;
  } catch {
    return null;
  }
};

export const getAdminPayoutSummary = async () => {
  await processMatureLedgerEntries();

  const existingSellerIds = (
    await SellerRepository.find({}).select("_id").lean()
  ).map((s) => s._id);

  const [ledgerAgg, payoutAgg, walletBalances, pendingCodShipments] =
    await Promise.all([
      SellerLedgerRepository.aggregate([
        { $match: { seller: { $in: existingSellerIds } } },
        {
          $group: {
            _id: { status: "$status", codSettled: "$codSettled" },
            netAmount: { $sum: "$netAmount" },
            grossAmount: { $sum: "$grossAmount" },
            commissionAmount: { $sum: "$commissionAmount" },
            count: { $sum: 1 },
          },
        },
      ]),
      PayoutRepository.aggregate([
        { $match: { seller: { $in: existingSellerIds } } },
        {
          $group: {
            _id: "$status",
            totalNet: { $sum: "$netAmount" },
            totalFee: { $sum: "$transferFee" },
            count: { $sum: 1 },
          },
        },
      ]),
      (async () => {
        if (!FlutterwaveService.getFlutterwaveCapabilities().v3) return [];
        try {
          const res = await FlutterwaveService.fetchWalletBalances();
          const unwrapped = unwrapFlwData(res);
          return Array.isArray(unwrapped) ? unwrapped : [];
        } catch {
          return [];
        }
      })(),
      ShipmentRepository.countDocuments({
        type: "forward",
        status: "delivered",
        seller: { $in: existingSellerIds },
        codAmount: { $gt: 0 },
        codSettled: { $ne: true },
      }),
    ]);

  let pendingHoldAmount = 0;
  let codAwaitingRemittanceAmount = 0;
  let availablePayableAmount = 0;
  let lockedAmount = 0;
  let paidOutLedgerAmount = 0;
  let totalCommissionEarned = 0;

  for (const row of ledgerAgg) {
    const st = row._id?.status;
    if (st !== "reversed") {
      totalCommissionEarned += row.commissionAmount || 0;
    }
    if (st === "pending_hold") {
      if (row._id?.codSettled === false) {
        codAwaitingRemittanceAmount += row.netAmount || 0;
      } else {
        pendingHoldAmount += row.netAmount || 0;
      }
    } else if (st === "available") {
      availablePayableAmount += row.netAmount || 0;
    } else if (st === "locked") {
      lockedAmount += row.netAmount || 0;
    } else if (st === "paid") {
      paidOutLedgerAmount += row.netAmount || 0;
    }
  }

  const processingPayouts =
    payoutAgg.find((p) => p._id === "processing")?.totalNet || 0;
  const paidPayoutsCount =
    payoutAgg.find((p) => p._id === "paid")?.count || 0;

  return {
    summary: {
      currency: "UGX",
      holdDays: Number(appConfig.payout?.holdDays ?? 7),
      minPayoutAmount: Number(appConfig.payout?.minAmount ?? 10000),
      feeBearer: appConfig.payout?.feeBearer || "platform",
      requireCodRemittance: Boolean(appConfig.payout?.requireCodRemittance),
      pendingHoldAmount,
      codAwaitingRemittanceAmount,
      availablePayableAmount,
      lockedAmount,
      processingPayouts,
      paidOutAmount: paidOutLedgerAmount,
      paidPayoutsCount,
      totalCommissionEarned,
      pendingCodShipments,
      walletBalances,
    },
  };
};

export const getEligibleSellerPayouts = async () => {
  await processMatureLedgerEntries();

  const minAmount = Number(appConfig.payout?.minAmount ?? 10000);
  const [rows, allApprovedSellers] = await Promise.all([
    SellerLedgerRepository.aggregate([
      {
        $match: {
          status: { $in: ["available", "pending_hold", "locked"] },
        },
      },
      {
        $group: {
          _id: "$seller",
          availableNet: {
            $sum: { $cond: [{ $eq: ["$status", "available"] }, "$netAmount", 0] },
          },
          availableGross: {
            $sum: { $cond: [{ $eq: ["$status", "available"] }, "$grossAmount", 0] },
          },
          availableCommission: {
            $sum: {
              $cond: [{ $eq: ["$status", "available"] }, "$commissionAmount", 0],
            },
          },
          availableCount: {
            $sum: { $cond: [{ $eq: ["$status", "available"] }, 1, 0] },
          },
          pendingHoldNet: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "pending_hold"] },
                    { $eq: ["$codSettled", true] },
                  ],
                },
                "$netAmount",
                0,
              ],
            },
          },
          codUnsettledNet: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "pending_hold"] },
                    { $eq: ["$codSettled", false] },
                  ],
                },
                "$netAmount",
                0,
              ],
            },
          },
          lockedNet: {
            $sum: { $cond: [{ $eq: ["$status", "locked"] }, "$netAmount", 0] },
          },
        },
      },
    ]),
    SellerRepository.find({ approvalStatus: "Approved", isActive: { $ne: false } })
      .populate("user", "name email mobileNumber"),
  ]);

  const rowBySeller = new Map(rows.map((r) => [String(r._id), r]));
  const extraSellerIds = rows
    .map((r) => String(r._id))
    .filter((id) => !allApprovedSellers.some((s) => String(s._id) === id));
  const extraSellers = extraSellerIds.length
    ? await SellerRepository.find({ _id: { $in: extraSellerIds } }).populate(
        "user",
        "name email mobileNumber"
      )
    : [];

  const sellers = [...allApprovedSellers, ...extraSellers];
  const flwV3Ready = FlutterwaveService.getFlutterwaveCapabilities().v3;

  const items = sellers
    .map((seller) => {
      const row = rowBySeller.get(String(seller._id)) || {
        availableGross: 0,
        availableCommission: 0,
        availableNet: 0,
        availableCount: 0,
        pendingHoldNet: 0,
        codUnsettledNet: 0,
        lockedNet: 0,
      };
      const destination = resolveSellerPayoutDestination(seller);
      return {
        seller: {
          _id: seller._id,
          storeName: seller.storeName,
          storeSlug: seller.storeSlug,
          commissionRate: seller.commissionRate,
          ownerName: seller.user?.name,
          ownerEmail: seller.user?.email,
        },
        destination,
        availableGross: row.availableGross,
        availableCommission: row.availableCommission,
        availableNet: row.availableNet,
        availableCount: row.availableCount,
        pendingHoldNet: row.pendingHoldNet,
        codUnsettledNet: row.codUnsettledNet,
        lockedNet: row.lockedNet,
        meetsMinThreshold: row.availableNet >= minAmount,
        canPayViaFlutterwave:
          destination.valid && row.availableNet >= minAmount && flwV3Ready,
      };
    })
    .sort(
      (a, b) =>
        b.availableNet - a.availableNet ||
        b.pendingHoldNet + b.codUnsettledNet - (a.pendingHoldNet + a.codUnsettledNet) ||
        a.seller.storeName.localeCompare(b.seller.storeName)
    );

  return { sellers: items, minPayoutAmount: minAmount };
};

export const listCodPendingShipments = async () => {
  const shipments = await ShipmentRepository.find({
    type: "forward",
    status: "delivered",
    codAmount: { $gt: 0 },
    codSettled: { $ne: true },
  })
    .populate("order", "orderNumber paymentMethod total deliveredAt")
    .populate("seller", "storeName")
    .sort("-deliveredAt")
    .limit(100);

  return { shipments };
};

export const previewSellerPayout = async (sellerId) => {
  await processMatureLedgerEntries();

  const seller = await SellerRepository.findById(sellerId).populate(
    "user",
    "name email"
  );
  if (!seller) throw createError("Seller not found", 404);

  const entries = await SellerLedgerRepository.find({
    seller: seller._id,
    status: "available",
  }).sort("createdAt");

  const grossAmount = entries.reduce((s, e) => s + (e.grossAmount || 0), 0);
  const commissionAmount = entries.reduce(
    (s, e) => s + (e.commissionAmount || 0),
    0
  );
  const netBeforeFee = entries.reduce((s, e) => s + (e.netAmount || 0), 0);

  const destination = resolveSellerPayoutDestination(seller);
  const feeBearer = appConfig.payout?.feeBearer || "platform";
  const transferFee =
    destination.valid && netBeforeFee > 0
      ? await quoteTransferFee(netBeforeFee, destination.method)
      : 0;
  const netAmount =
    feeBearer === "seller"
      ? Math.max(0, netBeforeFee - transferFee)
      : netBeforeFee;

  const ugxWallet = await getUgxWalletBalance();

  return {
    seller: {
      _id: seller._id,
      storeName: seller.storeName,
      commissionRate: seller.commissionRate,
      email: seller.user?.email,
    },
    destination,
    entriesCount: entries.length,
    grossAmount,
    commissionAmount,
    netBeforeFee,
    transferFee,
    feeBearer,
    netAmount,
    currency: "UGX",
    minPayoutAmount: Number(appConfig.payout?.minAmount ?? 10000),
    ugxWallet,
  };
};

export const executeSellerPayout = async (
  sellerId,
  {
    adminUserId,
    mode = "flutterwave",
    manualReference,
    note,
    forceBelowMin = false,
  } = {}
) => {
  await processMatureLedgerEntries();

  const seller = await SellerRepository.findById(sellerId).populate(
    "user",
    "name email"
  );
  if (!seller) throw createError("Seller not found", 404);

  const destination = resolveSellerPayoutDestination(seller);
  if (mode === "flutterwave" && !destination.valid) {
    throw createError(
      "Seller payout destination is incomplete. Seller must configure Uganda Mobile Money or Bank details first.",
      400
    );
  }
  if (mode === "manual" && !manualReference?.trim()) {
    throw createError("Manual settlement reference is required", 400);
  }

  const payoutNumber = generatePayoutNumber();
  const payout = new PayoutRepository.Payout({
    payoutNumber,
    seller: seller._id,
    ledgerEntries: [],
    netAmount: 1, // placeholder updated after lock
    currency: "UGX",
    destination: {
      method: mode === "manual" ? "manual" : destination.method,
      network: destination.network,
      phoneNumber: destination.phoneNumber,
      bankCode: destination.bankCode,
      bankName: destination.bankName,
      branchCode: destination.branchCode,
      branchName: destination.branchName,
      accountNumber: destination.accountNumber,
      accountHolderName: destination.accountHolderName,
    },
    mode,
    status: "pending",
    idempotencyKey: `payout:${payoutNumber}`,
    initiatedBy: adminUserId,
    note: note?.trim(),
  });
  await payout.save();

  // Atomically lock available ledger entries for this payout
  await SellerLedgerRepository.updateMany(
    { seller: seller._id, status: "available" },
    { $set: { status: "locked", payout: payout._id } }
  );

  const lockedEntries = await SellerLedgerRepository.find({
    payout: payout._id,
    status: "locked",
  });

  if (!lockedEntries.length) {
    await PayoutRepository.findByIdAndUpdate(payout._id, {
      $set: { status: "cancelled", failureReason: "No available balance" },
    });
    throw createError("No available seller earnings ready for payout", 400);
  }

  const unlockAndCancel = async (reason, statusCode = 400) => {
    await SellerLedgerRepository.updateMany(
      { _id: { $in: lockedEntries.map((e) => e._id) }, status: "locked" },
      { $set: { status: "available" }, $unset: { payout: "" } }
    );
    payout.status = "cancelled";
    payout.failureReason = reason;
    await payout.save();
    throw createError(reason, statusCode);
  };

  const grossAmount = lockedEntries.reduce((s, e) => s + (e.grossAmount || 0), 0);
  const commissionAmount = lockedEntries.reduce(
    (s, e) => s + (e.commissionAmount || 0),
    0
  );
  const adjustmentsAmount = lockedEntries
    .filter((e) => e.type !== "shipment_earning")
    .reduce((s, e) => s + (e.netAmount || 0), 0);
  const netBeforeFee = lockedEntries.reduce((s, e) => s + (e.netAmount || 0), 0);

  const minAmount = Number(appConfig.payout?.minAmount ?? 10000);
  if (netBeforeFee <= 0 || (!forceBelowMin && netBeforeFee < minAmount)) {
    await unlockAndCancel(
      `Payable balance (${netBeforeFee} UGX) is below minimum payout threshold (${minAmount} UGX)`
    );
  }

  const feeBearer = appConfig.payout?.feeBearer || "platform";
  const transferFee =
    mode === "flutterwave"
      ? await quoteTransferFee(netBeforeFee, destination.method)
      : 0;
  const netAmount =
    feeBearer === "seller"
      ? Math.max(0, netBeforeFee - transferFee)
      : netBeforeFee;

  if (netAmount <= 0) {
    await unlockAndCancel("Net payout after transfer fee must be greater than zero");
  }

  if (mode === "flutterwave") {
    const ugxWallet = await getUgxWalletBalance();
    const availableBalance = Number(ugxWallet?.available_balance);
    if (
      ugxWallet &&
      Number.isFinite(availableBalance) &&
      availableBalance < netAmount + (feeBearer === "platform" ? transferFee : 0)
    ) {
      await unlockAndCancel(
        `Insufficient Flutterwave UGX wallet balance (${Math.round(
          availableBalance
        )} UGX available)`,
        409
      );
    }
  }

  payout.ledgerEntries = lockedEntries.map((e) => e._id);
  payout.grossAmount = grossAmount;
  payout.commissionAmount = commissionAmount;
  payout.adjustmentsAmount = adjustmentsAmount;
  payout.transferFee = transferFee;
  payout.feeBearer = feeBearer;
  payout.netAmount = netAmount;

  if (mode === "manual") {
    payout.status = "paid";
    payout.manualReference = manualReference.trim();
    payout.paidAt = new Date();
    await payout.save();
    await finalizePaidPayout(payout, seller);
    return { payout };
  }

  // Execute live Flutterwave UGX transfer
  payout.attemptCount += 1;
  const reference = `${payout.payoutNumber}-A${payout.attemptCount}`;
  payout.status = "processing";
  payout.flutterwave = {
    reference,
    initiatedAt: new Date(),
  };
  await payout.save();

  try {
    const flwRes = await FlutterwaveService.initiateTransfer({
      accountBank: destination.accountBank,
      accountNumber: destination.accountNumber,
      amount: payout.netAmount,
      currency: "UGX",
      beneficiaryName: destination.accountHolderName,
      destinationBranchCode: destination.branchCode || undefined,
      narration: `NileCart payout ${payout.payoutNumber}`,
      reference,
      debitCurrency: "UGX",
      meta: {
        payout_id: String(payout._id),
        payout_number: payout.payoutNumber,
        seller_id: String(seller._id),
      },
    });

    const updated = await applyTransferOutcome(payout, unwrapFlwData(flwRes) || {});
    return { payout: updated };
  } catch (err) {
    const reason = err?.message || "Flutterwave transfer request failed";
    payout.status = "failed";
    payout.failureReason = reason;
    await payout.save();
    await releaseFailedPayout(payout, seller, reason);
    throw createError(reason, err?.statusCode || 502);
  }
};

export const retryPayout = async (payoutId) => {
  const payout = await PayoutRepository.findById(payoutId);
  if (!payout) throw createError("Payout not found", 404);
  if (payout.status !== "failed") {
    throw createError("Only failed payouts can be retried", 400);
  }

  const seller = await SellerRepository.findById(payout.seller).populate(
    "user",
    "name email"
  );
  if (!seller) throw createError("Seller not found", 404);

  const destination = resolveSellerPayoutDestination(seller);
  if (!destination.valid) {
    throw createError("Seller payout destination is incomplete", 400);
  }

  // Re-lock original ledger entries that are still available
  await SellerLedgerRepository.updateMany(
    { _id: { $in: payout.ledgerEntries }, status: "available" },
    { $set: { status: "locked", payout: payout._id } }
  );

  const locked = await SellerLedgerRepository.find({
    _id: { $in: payout.ledgerEntries },
    payout: payout._id,
    status: "locked",
  });

  if (locked.length !== payout.ledgerEntries.length) {
    await SellerLedgerRepository.updateMany(
      { _id: { $in: locked.map((e) => e._id) }, status: "locked" },
      { $set: { status: "available" }, $unset: { payout: "" } }
    );
    throw createError(
      "Some shipments from this failed payout have already been settled in another payout. Start a fresh payout instead.",
      409
    );
  }

  payout.attemptCount += 1;
  const reference = `${payout.payoutNumber}-A${payout.attemptCount}`;
  payout.destination = {
    method: destination.method,
    network: destination.network,
    phoneNumber: destination.phoneNumber,
    bankCode: destination.bankCode,
    bankName: destination.bankName,
    branchCode: destination.branchCode,
    branchName: destination.branchName,
    accountNumber: destination.accountNumber,
    accountHolderName: destination.accountHolderName,
  };
  payout.status = "processing";
  payout.failureReason = undefined;
  payout.flutterwave = {
    ...(payout.flutterwave || {}),
    reference,
    initiatedAt: new Date(),
  };
  await payout.save();

  try {
    const flwRes = await FlutterwaveService.initiateTransfer({
      accountBank: destination.accountBank,
      accountNumber: destination.accountNumber,
      amount: payout.netAmount,
      currency: "UGX",
      beneficiaryName: destination.accountHolderName,
      destinationBranchCode: destination.branchCode || undefined,
      narration: `NileCart payout ${payout.payoutNumber}`,
      reference,
      debitCurrency: "UGX",
      meta: {
        payout_id: String(payout._id),
        payout_number: payout.payoutNumber,
        seller_id: String(seller._id),
        retry: payout.attemptCount,
      },
    });
    const updated = await applyTransferOutcome(payout, unwrapFlwData(flwRes) || {});
    return { payout: updated };
  } catch (err) {
    const reason = err?.message || "Flutterwave transfer retry failed";
    payout.status = "failed";
    payout.failureReason = reason;
    await payout.save();
    await releaseFailedPayout(payout, seller, reason);
    throw createError(reason, err?.statusCode || 502);
  }
};

export const listAdminPayouts = async ({ page = 1, limit = 20, status, sellerId } = {}) => {
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(50, parseInt(limit, 10) || 20);
  const skip = (pageNum - 1) * limitNum;

  const filter = {};
  if (status) filter.status = status;
  if (sellerId) filter.seller = sellerId;

  const [payouts, total] = await Promise.all([
    PayoutRepository.find(filter)
      .populate("seller", "storeName storeSlug")
      .populate("initiatedBy", "name email")
      .sort("-createdAt")
      .skip(skip)
      .limit(limitNum),
    PayoutRepository.countDocuments(filter),
  ]);

  return {
    payouts,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum) || 1,
    },
  };
};

export const getSellerEarnings = async (sellerId) => {
  await processMatureLedgerEntries();

  const seller = await SellerRepository.findById(sellerId);
  const [ledgerAgg, ledgerEntries, payouts] = await Promise.all([
    SellerLedgerRepository.aggregate([
      { $match: { seller: new mongoose.Types.ObjectId(sellerId) } },
      {
        $group: {
          _id: { status: "$status", codSettled: "$codSettled" },
          netAmount: { $sum: "$netAmount" },
          grossAmount: { $sum: "$grossAmount" },
          commissionAmount: { $sum: "$commissionAmount" },
          count: { $sum: 1 },
        },
      },
    ]),
    SellerLedgerRepository.find({ seller: sellerId })
      .populate("order", "orderNumber paymentMethod")
      .populate("shipment", "shipmentNumber deliveredAt")
      .sort("-createdAt")
      .limit(50),
    PayoutRepository.find({ seller: sellerId }).sort("-createdAt").limit(25),
  ]);

  let pendingHoldAmount = 0;
  let codAwaitingRemittanceAmount = 0;
  let availableAmount = 0;
  let lockedAmount = 0;
  let paidAmount = 0;
  let totalGrossSales = 0;
  let totalCommission = 0;

  for (const row of ledgerAgg) {
    const st = row._id?.status;
    if (st !== "reversed") {
      totalGrossSales += row.grossAmount || 0;
      totalCommission += row.commissionAmount || 0;
    }
    if (st === "pending_hold") {
      if (row._id?.codSettled === false) {
        codAwaitingRemittanceAmount += row.netAmount || 0;
      } else {
        pendingHoldAmount += row.netAmount || 0;
      }
    } else if (st === "available") {
      availableAmount += row.netAmount || 0;
    } else if (st === "locked") {
      lockedAmount += row.netAmount || 0;
    } else if (st === "paid") {
      paidAmount += row.netAmount || 0;
    }
  }

  return {
    earnings: {
      currency: "UGX",
      commissionRate: Number(seller?.commissionRate || 0),
      holdDays: Number(appConfig.payout?.holdDays ?? 7),
      minPayoutAmount: Number(appConfig.payout?.minAmount ?? 10000),
      pendingHoldAmount,
      codAwaitingRemittanceAmount,
      availableAmount,
      lockedAmount,
      paidAmount,
      totalGrossSales,
      totalCommission,
      destination: resolveSellerPayoutDestination(seller),
    },
    ledgerEntries,
    payouts,
  };
};
