import mongoose from "mongoose";
import Order from "../models/Order.js";
import Shipment from "../models/Shipment.js";
import Seller from "../models/Seller.js";
import SellerLedgerEntry from "../models/SellerLedgerEntry.js";

const TIMEZONE = "Africa/Kampala";
const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

const EXCLUDED_ORDER_STATUSES = ["cancelled", "returned", "delivery_failed"];
const EXCLUDED_SHIPMENT_STATUSES = new Set([
  "cancelled",
  "pickup_failed",
  "delivery_failed",
  "rto_initiated",
  "returned",
]);

const SHORT_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const pad2 = (n) => String(n).padStart(2, "0");

const toKampalaShifted = (date) =>
  new Date(new Date(date).getTime() + EAT_OFFSET_MS);

const kampalaWallToUtc = (year, month, day, hour = 0) =>
  new Date(Date.UTC(year, month, day, hour, 0, 0, 0) - EAT_OFFSET_MS);

const getKampalaParts = (date) => {
  const s = toKampalaShifted(date);
  return {
    year: s.getUTCFullYear(),
    month: s.getUTCMonth(),
    day: s.getUTCDate(),
    hour: s.getUTCHours(),
    weekday: s.getUTCDay(),
  };
};

const formatDateKey = (year, month, day) =>
  `${year}-${pad2(month + 1)}-${pad2(day)}`;

const formatHourKey = (year, month, day, hour) =>
  `${formatDateKey(year, month, day)}-${pad2(hour)}`;

const formatMonthKey = (year, month) => `${year}-${pad2(month + 1)}`;

const clampRate = (rate) => Math.max(0, Math.min(100, Number(rate || 0)));

const isValidRevenueOrder = (order) => {
  if (!order) return false;
  if (EXCLUDED_ORDER_STATUSES.includes(order.orderStatus)) return false;
  if (order.paymentStatus === "refunded") return false;
  if (order.paymentMethod === "card" && order.paymentStatus !== "paid") {
    return false;
  }
  return true;
};

const createEmptyBucket = (key, label, fullLabel) => ({
  key,
  label,
  fullLabel,
  grossAmount: 0,
  commissionAmount: 0,
  netAmount: 0,
  ordersCount: 0,
});

const buildTimelineTemplate = (now = new Date()) => {
  const kNow = getKampalaParts(now);
  const todayStartUtc = kampalaWallToUtc(kNow.year, kNow.month, kNow.day, 0);

  const todayBuckets = [];
  for (let h = 0; h < 24; h += 1) {
    const key = formatHourKey(kNow.year, kNow.month, kNow.day, h);
    const label = `${pad2(h)}:00`;
    todayBuckets.push(
      createEmptyBucket(key, label, `${pad2(h)}:00 – ${pad2(h)}:59 EAT`)
    );
  }

  const weeklyBuckets = [];
  const weeklyStartUtc = new Date(todayStartUtc.getTime() - 6 * DAY_MS);
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date(todayStartUtc.getTime() - i * DAY_MS);
    const p = getKampalaParts(d);
    const key = formatDateKey(p.year, p.month, p.day);
    weeklyBuckets.push(
      createEmptyBucket(
        key,
        SHORT_WEEKDAYS[p.weekday],
        `${SHORT_WEEKDAYS[p.weekday]}, ${p.day} ${SHORT_MONTHS[p.month]} ${p.year}`
      )
    );
  }

  const monthlyBuckets = [];
  const monthlyStartUtc = new Date(todayStartUtc.getTime() - 29 * DAY_MS);
  for (let i = 29; i >= 0; i -= 1) {
    const d = new Date(todayStartUtc.getTime() - i * DAY_MS);
    const p = getKampalaParts(d);
    const key = formatDateKey(p.year, p.month, p.day);
    monthlyBuckets.push(
      createEmptyBucket(
        key,
        `${p.day} ${SHORT_MONTHS[p.month]}`,
        `${p.day} ${SHORT_MONTHS[p.month]} ${p.year}`
      )
    );
  }

  const yearlyBuckets = [];
  const yearlyStartDate = new Date(Date.UTC(kNow.year, kNow.month - 11, 1));
  const yearlyStartUtc = kampalaWallToUtc(
    yearlyStartDate.getUTCFullYear(),
    yearlyStartDate.getUTCMonth(),
    1,
    0
  );
  for (let i = 11; i >= 0; i -= 1) {
    const mDate = new Date(Date.UTC(kNow.year, kNow.month - i, 1));
    const y = mDate.getUTCFullYear();
    const m = mDate.getUTCMonth();
    const key = formatMonthKey(y, m);
    yearlyBuckets.push(
      createEmptyBucket(key, SHORT_MONTHS[m], `${SHORT_MONTHS[m]} ${y}`)
    );
  }

  return {
    windows: {
      todayStartUtc,
      weeklyStartUtc,
      monthlyStartUtc,
      yearlyStartUtc,
    },
    charts: {
      today: todayBuckets,
      weekly: weeklyBuckets,
      monthly: monthlyBuckets,
      yearly: yearlyBuckets,
    },
    maps: {
      today: new Map(todayBuckets.map((b) => [b.key, b])),
      weekly: new Map(weeklyBuckets.map((b) => [b.key, b])),
      monthly: new Map(monthlyBuckets.map((b) => [b.key, b])),
      yearly: new Map(yearlyBuckets.map((b) => [b.key, b])),
    },
    summary: {
      today: { grossAmount: 0, commissionAmount: 0, netAmount: 0, ordersCount: 0 },
      weekly: { grossAmount: 0, commissionAmount: 0, netAmount: 0, ordersCount: 0 },
      monthly: { grossAmount: 0, commissionAmount: 0, netAmount: 0, ordersCount: 0 },
      yearly: { grossAmount: 0, commissionAmount: 0, netAmount: 0, ordersCount: 0 },
    },
  };
};

const addContribution = (timeline, createdAt, rawMetrics) => {
  const metrics = {
    grossAmount: Math.round(rawMetrics.grossAmount || 0),
    commissionAmount: Math.round(rawMetrics.commissionAmount || 0),
    netAmount: Math.round(rawMetrics.netAmount || 0),
    ordersCount: rawMetrics.ordersCount || 0,
  };
  const ts = new Date(createdAt);
  const p = getKampalaParts(ts);
  const { windows, maps, summary } = timeline;

  const applyTo = (bucketMap, summaryEntry, key) => {
    summaryEntry.grossAmount += metrics.grossAmount;
    summaryEntry.commissionAmount += metrics.commissionAmount;
    summaryEntry.netAmount += metrics.netAmount;
    summaryEntry.ordersCount += metrics.ordersCount;

    const bucket = bucketMap.get(key);
    if (bucket) {
      bucket.grossAmount += metrics.grossAmount;
      bucket.commissionAmount += metrics.commissionAmount;
      bucket.netAmount += metrics.netAmount;
      bucket.ordersCount += metrics.ordersCount;
    }
  };

  if (ts >= windows.yearlyStartUtc) {
    applyTo(maps.yearly, summary.yearly, formatMonthKey(p.year, p.month));
  }
  if (ts >= windows.monthlyStartUtc) {
    applyTo(maps.monthly, summary.monthly, formatDateKey(p.year, p.month, p.day));
  }
  if (ts >= windows.weeklyStartUtc) {
    applyTo(maps.weekly, summary.weekly, formatDateKey(p.year, p.month, p.day));
  }
  if (ts >= windows.todayStartUtc) {
    applyTo(
      maps.today,
      summary.today,
      formatHourKey(p.year, p.month, p.day, p.hour)
    );
  }
};

const finalizeTimelineResponse = (timeline, primaryField) => {
  const withPrimary = (entry) => ({
    grossAmount: Math.round(entry.grossAmount),
    commissionAmount: Math.round(entry.commissionAmount),
    netAmount: Math.round(entry.netAmount),
    amount: Math.round(entry[primaryField] ?? entry.grossAmount),
    ordersCount: entry.ordersCount,
  });

  const roundBuckets = (buckets) =>
    buckets.map((b) => ({
      ...b,
      grossAmount: Math.round(b.grossAmount),
      commissionAmount: Math.round(b.commissionAmount),
      netAmount: Math.round(b.netAmount),
    }));

  return {
    currency: "UGX",
    timezone: TIMEZONE,
    primaryMetric: primaryField,
    summary: {
      today: withPrimary(timeline.summary.today),
      weekly: withPrimary(timeline.summary.weekly),
      monthly: withPrimary(timeline.summary.monthly),
      yearly: withPrimary(timeline.summary.yearly),
    },
    charts: {
      today: roundBuckets(timeline.charts.today),
      weekly: roundBuckets(timeline.charts.weekly),
      monthly: roundBuckets(timeline.charts.monthly),
      yearly: roundBuckets(timeline.charts.yearly),
    },
  };
};

/**
 * Compute Today / Weekly (7d) / Monthly (30d) / Yearly (12m) marketplace
 * revenue (GMV), platform commission, and seller net earnings for Admin.
 */
export const getAdminEarningsAnalytics = async (now = new Date()) => {
  const timeline = buildTimelineTemplate(now);

  const orders = await Order.find({
    createdAt: { $gte: timeline.windows.yearlyStartUtc },
    orderStatus: { $nin: EXCLUDED_ORDER_STATUSES },
    paymentStatus: { $ne: "refunded" },
  })
    .select(
      "_id items paymentMethod paymentStatus orderStatus subtotal discount shippingFee total refundedAmount createdAt"
    )
    .lean();

  const validOrders = orders.filter(isValidRevenueOrder);
  if (validOrders.length === 0) {
    return finalizeTimelineResponse(timeline, "grossAmount");
  }

  const orderIds = validOrders.map((o) => o._id);

  const [shipments, ledgerEntries] = await Promise.all([
    Shipment.find({ order: { $in: orderIds }, type: "forward" })
      .select("_id order seller itemsSubtotal status")
      .lean(),
    SellerLedgerEntry.find({
      order: { $in: orderIds },
      status: { $ne: "reversed" },
    })
      .select("order shipment seller type grossAmount commissionAmount netAmount")
      .lean(),
  ]);

  const sellerIdSet = new Set();
  for (const s of shipments) {
    if (s.seller) sellerIdSet.add(String(s.seller));
  }
  for (const o of validOrders) {
    for (const item of o.items || []) {
      if (item.seller) sellerIdSet.add(String(item.seller));
    }
  }

  const sellers = sellerIdSet.size
    ? await Seller.find({ _id: { $in: [...sellerIdSet] } })
        .select("_id commissionRate")
        .lean()
    : [];
  const rateBySeller = new Map(
    sellers.map((s) => [String(s._id), clampRate(s.commissionRate)])
  );

  const shipmentsByOrder = new Map();
  for (const s of shipments) {
    const key = String(s.order);
    if (!shipmentsByOrder.has(key)) shipmentsByOrder.set(key, []);
    shipmentsByOrder.get(key).push(s);
  }

  const earningLedgerByShipment = new Map();
  const adjustmentsByOrder = new Map();
  for (const l of ledgerEntries) {
    if (l.type === "shipment_earning" && l.shipment) {
      earningLedgerByShipment.set(String(l.shipment), l);
    } else if (l.order) {
      const oKey = String(l.order);
      if (!adjustmentsByOrder.has(oKey)) {
        adjustmentsByOrder.set(oKey, { commissionAmount: 0, netAmount: 0 });
      }
      const adj = adjustmentsByOrder.get(oKey);
      adj.commissionAmount += Number(l.commissionAmount || 0);
      adj.netAmount += Number(l.netAmount || 0);
    }
  }

  for (const order of validOrders) {
    const oKey = String(order._id);
    const orderShipments = shipmentsByOrder.get(oKey) || [];
    const refund = Math.max(0, Number(order.refundedAmount || 0));

    let grossAmount = 0;
    let commissionAmount = 0;
    let netAmount = 0;

    if (orderShipments.length > 0) {
      const validShipments = orderShipments.filter(
        (s) => !EXCLUDED_SHIPMENT_STATUSES.has(s.status)
      );
      if (validShipments.length === 0) continue;

      let validSubtotal = 0;
      for (const s of validShipments) {
        const ledger = earningLedgerByShipment.get(String(s._id));
        if (ledger) {
          validSubtotal += Number(ledger.grossAmount || 0);
          commissionAmount += Number(ledger.commissionAmount || 0);
          netAmount += Number(ledger.netAmount || 0);
        } else {
          const sub = Math.max(0, Math.round(Number(s.itemsSubtotal || 0)));
          const rate = rateBySeller.get(String(s.seller)) ?? 0;
          const comm = Math.round((sub * rate) / 100);
          validSubtotal += sub;
          commissionAmount += comm;
          netAmount += Math.max(0, sub - comm);
        }
      }

      if (validShipments.length === orderShipments.length) {
        grossAmount = Math.max(0, Number(order.total || 0) - refund);
      } else {
        grossAmount = Math.max(0, validSubtotal - refund);
      }
    } else {
      grossAmount = Math.max(0, Number(order.total || 0) - refund);
      let estimatedComm = 0;
      for (const item of order.items || []) {
        const itemTotal = Number(item.price || 0) * Number(item.quantity || 1);
        const rate = item.seller ? rateBySeller.get(String(item.seller)) ?? 0 : 0;
        estimatedComm += Math.round((itemTotal * rate) / 100);
      }
      commissionAmount = estimatedComm;
      netAmount = Math.max(0, grossAmount - commissionAmount);
    }

    const adj = adjustmentsByOrder.get(oKey);
    if (adj) {
      commissionAmount += adj.commissionAmount;
      netAmount += adj.netAmount;
    }

    addContribution(timeline, order.createdAt, {
      grossAmount,
      commissionAmount: Math.max(0, commissionAmount),
      netAmount: Math.max(0, netAmount),
      ordersCount: 1,
    });
  }

  return finalizeTimelineResponse(timeline, "grossAmount");
};

/**
 * Compute Today / Weekly (7d) / Monthly (30d) / Yearly (12m) seller
 * net earnings, gross sales, and platform commissions.
 */
export const getSellerEarningsAnalytics = async (
  sellerId,
  sellerProductIds = [],
  now = new Date()
) => {
  const timeline = buildTimelineTemplate(now);
  const sellerObjId = new mongoose.Types.ObjectId(String(sellerId));
  const productIdSet = new Set(sellerProductIds.map((id) => String(id)));

  const sellerDoc = await Seller.findById(sellerObjId)
    .select("commissionRate")
    .lean();
  const commissionRate = clampRate(sellerDoc?.commissionRate);

  const orConditions = [{ "items.seller": sellerObjId }];
  if (sellerProductIds.length > 0) {
    orConditions.push({ "items.product": { $in: sellerProductIds } });
  }

  const orders = await Order.find({
    createdAt: { $gte: timeline.windows.yearlyStartUtc },
    orderStatus: { $nin: EXCLUDED_ORDER_STATUSES },
    paymentStatus: { $ne: "refunded" },
    $or: orConditions,
  })
    .select(
      "_id items paymentMethod paymentStatus orderStatus subtotal refundedAmount createdAt"
    )
    .lean();

  const validOrders = orders.filter(isValidRevenueOrder);
  if (validOrders.length === 0) {
    return finalizeTimelineResponse(timeline, "netAmount");
  }

  const orderIds = validOrders.map((o) => o._id);

  const [shipments, ledgerEntries] = await Promise.all([
    Shipment.find({
      order: { $in: orderIds },
      seller: sellerObjId,
      type: "forward",
    })
      .select("_id order itemsSubtotal status")
      .lean(),
    SellerLedgerEntry.find({
      order: { $in: orderIds },
      seller: sellerObjId,
      status: { $ne: "reversed" },
    })
      .select("order shipment type grossAmount commissionAmount netAmount")
      .lean(),
  ]);

  const shipmentByOrder = new Map(shipments.map((s) => [String(s.order), s]));
  const earningLedgerByOrder = new Map();
  const adjustmentsByOrder = new Map();

  for (const l of ledgerEntries) {
    const oKey = String(l.order);
    if (l.type === "shipment_earning") {
      earningLedgerByOrder.set(oKey, l);
    } else {
      if (!adjustmentsByOrder.has(oKey)) {
        adjustmentsByOrder.set(oKey, { commissionAmount: 0, netAmount: 0 });
      }
      const adj = adjustmentsByOrder.get(oKey);
      adj.commissionAmount += Number(l.commissionAmount || 0);
      adj.netAmount += Number(l.netAmount || 0);
    }
  }

  for (const order of validOrders) {
    const oKey = String(order._id);
    const shipment = shipmentByOrder.get(oKey);
    if (shipment && EXCLUDED_SHIPMENT_STATUSES.has(shipment.status)) {
      continue;
    }

    let grossAmount = 0;
    let commissionAmount = 0;
    let netAmount = 0;

    const ledger = earningLedgerByOrder.get(oKey);
    if (ledger) {
      grossAmount = Number(ledger.grossAmount || 0);
      commissionAmount = Number(ledger.commissionAmount || 0);
      netAmount = Number(ledger.netAmount || 0);
    } else {
      if (shipment) {
        grossAmount = Math.max(0, Math.round(Number(shipment.itemsSubtotal || 0)));
      } else {
        for (const item of order.items || []) {
          const belongsToSeller =
            (item.seller && String(item.seller) === String(sellerObjId)) ||
            (item.product && productIdSet.has(String(item.product)));
          if (belongsToSeller) {
            grossAmount +=
              Number(item.price || 0) * Number(item.quantity || 1);
          }
        }
        grossAmount = Math.max(0, Math.round(grossAmount));
      }

      commissionAmount = Math.round((grossAmount * commissionRate) / 100);
      netAmount = Math.max(0, grossAmount - commissionAmount);
    }

    const adj = adjustmentsByOrder.get(oKey);
    if (adj) {
      commissionAmount += adj.commissionAmount;
      netAmount += adj.netAmount;
    }

    addContribution(timeline, order.createdAt, {
      grossAmount,
      commissionAmount: Math.max(0, commissionAmount),
      netAmount: Math.max(0, netAmount),
      ordersCount: 1,
    });
  }

  return finalizeTimelineResponse(timeline, "netAmount");
};
