import { serviceHandler } from "../utils/helpers/controllerHelpers.js";
import * as PayoutService from "../services/payout.service.js";
import * as FlutterwaveService from "../services/flutterwave.service.js";

export const getAdminPayoutSummary = serviceHandler(() =>
  PayoutService.getAdminPayoutSummary()
);

export const listEligibleSellerPayouts = serviceHandler(() =>
  PayoutService.getEligibleSellerPayouts()
);

export const listAdminPayouts = serviceHandler((req) =>
  PayoutService.listAdminPayouts(req.query)
);

export const listCodPendingShipments = serviceHandler(() =>
  PayoutService.listCodPendingShipments()
);

export const previewSellerPayout = serviceHandler((req) =>
  PayoutService.previewSellerPayout(req.params.sellerId)
);

export const executeSellerPayout = serviceHandler((req) =>
  PayoutService.executeSellerPayout(req.params.sellerId, {
    adminUserId: req.user._id,
    mode: req.body?.mode || "flutterwave",
    manualReference: req.body?.manualReference,
    note: req.body?.note,
    forceBelowMin: Boolean(req.body?.forceBelowMin),
  })
);

export const retryPayout = serviceHandler((req) =>
  PayoutService.retryPayout(req.params.id)
);

export const markShipmentCodSettled = serviceHandler((req) =>
  PayoutService.markShipmentCodSettled(req.params.id, req.user._id, {
    note: req.body?.note,
  })
);

export const getMySellerEarnings = serviceHandler((req) =>
  PayoutService.getSellerEarnings(req.seller._id)
);

const unwrapArray = (res) => {
  if (Array.isArray(res)) return res;
  if (Array.isArray(res?.data)) return res.data;
  return [];
};

export const getUgandaBanks = serviceHandler(async () => {
  try {
    const res = await FlutterwaveService.getCountryBanks("UG");
    return { banks: unwrapArray(res) };
  } catch {
    return { banks: [] };
  }
});

export const getBankBranches = serviceHandler(async (req) => {
  try {
    const res = await FlutterwaveService.getBankBranches(req.params.bankId);
    return { branches: unwrapArray(res) };
  } catch {
    return { branches: [] };
  }
});
