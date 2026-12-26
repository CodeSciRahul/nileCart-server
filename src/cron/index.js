import { appConfig } from "../config/index.js";
import { processPendingPaymentReminders } from "../services/paymentEmail.service.js";
import {
  processDeliveryOutbox,
  reconcileStaleShipments,
} from "../services/tookan.service.js";
import { processMatureLedgerEntries } from "../services/payout.service.js";

let reminderTimer = null;
let tookanTimer = null;
let payoutTimer = null;

/**
 * Lightweight in-process scheduler for payment pending reminders (F5)
 * and Tookan outbox retries / stale shipment reconciliation.
 */
export const startCronJobs = () => {
  if (!reminderTimer) {
    const checkMinutes = Number(appConfig.payment?.reminderCheckMinutes) || 5;
    const intervalMs = Math.max(1, checkMinutes) * 60 * 1000;

    const tick = async () => {
      try {
        const result = await processPendingPaymentReminders();
        if (result.scanned > 0) {
          console.log(
            `[cron] payment reminders: scanned=${result.scanned}, minutes=${result.reminderMinutes}`
          );
        }
      } catch (err) {
        console.error("[cron] payment reminder job failed:", err.message || err);
      }
    };

    // First run after one check interval (avoid stampede on boot)
    reminderTimer = setInterval(tick, intervalMs);
    if (typeof reminderTimer.unref === "function") reminderTimer.unref();

    console.log(
      `[cron] Payment pending reminder job started (every ${checkMinutes}m, threshold ${appConfig.payment?.pendingReminderMinutes || 30}m)`
    );
  }

  if (!tookanTimer && appConfig.tookan?.enabled) {
    const tookanMinutes = Number(appConfig.tookan?.reconcileCheckMinutes) || 5;
    const tookanIntervalMs = Math.max(1, tookanMinutes) * 60 * 1000;

    const tookanTick = async () => {
      try {
        const outbox = await processDeliveryOutbox();
        const reconcile = await reconcileStaleShipments();
        if (outbox.processed > 0 || outbox.failed > 0 || reconcile.updated > 0) {
          console.log(
            `[cron] tookan sync: outbox(processed=${outbox.processed}, failed=${outbox.failed}), reconcile(scanned=${reconcile.scanned}, updated=${reconcile.updated})`
          );
        }
      } catch (err) {
        console.error("[cron] tookan sync job failed:", err.message || err);
      }
    };

    tookanTimer = setInterval(tookanTick, tookanIntervalMs);
    if (typeof tookanTimer.unref === "function") tookanTimer.unref();

    console.log(
      `[cron] Tookan delivery outbox & reconciliation job started (every ${tookanMinutes}m)`
    );
  }

  if (!payoutTimer) {
    const payoutMinutes = Number(appConfig.payout?.reconcileCheckMinutes) || 5;
    const payoutIntervalMs = Math.max(1, payoutMinutes) * 60 * 1000;

    const payoutTick = async () => {
      try {
        const res = await processMatureLedgerEntries();
        if (res.unlockedCount > 0 || res.reconciledTransfers > 0) {
          console.log(
            `[cron] payout sync: unlocked=${res.unlockedCount}, reconciledTransfers=${res.reconciledTransfers}`
          );
        }
      } catch (err) {
        console.error("[cron] payout job failed:", err.message || err);
      }
    };

    payoutTimer = setInterval(payoutTick, payoutIntervalMs);
    if (typeof payoutTimer.unref === "function") payoutTimer.unref();

    console.log(
      `[cron] Seller payout maturity & transfer reconciliation job started (every ${payoutMinutes}m)`
    );
  }
};

export const stopCronJobs = () => {
  if (reminderTimer) {
    clearInterval(reminderTimer);
    reminderTimer = null;
  }
  if (tookanTimer) {
    clearInterval(tookanTimer);
    tookanTimer = null;
  }
  if (payoutTimer) {
    clearInterval(payoutTimer);
    payoutTimer = null;
  }
};
