import express from "express";
import {
  cardSummary,
  devoteeCampaignersExport,
  devoteeReport,
  donationTrend,
  prasadamReport,
} from "../controllers/dashboard.controller.js";
import { verifyToken } from "../middlewares/verifyToken.middleware.js";
import { authorizeRole } from "../middlewares/onlyAdmin.middleware.js";
import { asyncHandlers } from "../utils/handlers.js";
import { response } from "../utils/response.js";
import { capturePaymentService } from "../services/payment.service.js";
import Donation from "../models/donation.model.js";
import Payment from "../models/payment.model.js";
import Campaign from "../models/campaign.model.js";
import Campaigner from "../models/campaigner.model.js";
import mongoose from "mongoose";

import razorpay from "../config/razorpay.js";
import { istDayStart, istDayEnd } from "../utils/utils.js";
import { reconcilePendingDonations } from "../services/reconcile.service.js";
import WebhookLog from "../models/webhookLog.model.js";

const dashboardRouter = express.Router();

dashboardRouter.get("/summary", verifyToken, authorizeRole("admin", "devotee"), cardSummary);
dashboardRouter.get("/donation-trend", verifyToken, authorizeRole("admin", "devotee"), donationTrend);
dashboardRouter.get("/reports/devotee-summary", verifyToken, authorizeRole("admin", "superAdmin"), devoteeReport);
dashboardRouter.get("/reports/devotee-campaigners-export", verifyToken, authorizeRole("admin", "superAdmin"), devoteeCampaignersExport);
dashboardRouter.get("/reports/prasadam", verifyToken, authorizeRole("admin", "superAdmin"), prasadamReport);

dashboardRouter.get(
  "/reports/dcc-seva-codes",
  verifyToken,
  authorizeRole("admin", "superAdmin"),
  asyncHandlers(async (req, res) => {
    const { fromDate, toDate, page = 1, pageSize = 100 } = req.query;

    const filter = { status: "success" };
    if (fromDate || toDate) {
      filter.createdAt = {};
      if (fromDate) filter.createdAt.$gte = istDayStart(fromDate);
      if (toDate) {
        const to = istDayEnd(toDate);
        filter.createdAt.$lte = to;
      }
    }

    const skip = (Number(page) - 1) * Number(pageSize);

    const [donations, total] = await Promise.all([
      Donation.find(filter)
        .select("donorName donorPhone amount receiptNumber dccRequestPayload seva createdAt")
        .populate("seva", "sevaCategory sevaSubCategory sevaCode")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(pageSize)),
      Donation.countDocuments(filter),
    ]);

    const results = donations.map((d) => ({
      donationId: d._id,
      donorName: d.donorName,
      donorPhone: d.donorPhone,
      amount: d.amount,
      receiptNumber: d.receiptNumber,
      sevaSelected: d.seva
        ? `${d.seva.sevaCategory} - ${d.seva.sevaSubCategory} (${d.seva.sevaCode})`
        : "No seva selected (default used)",
      // What was ACTUALLY sent to DCC — the real source of truth.
      // null for donations created before this tracking was added.
      sevaCategorySent: d.dccRequestPayload?.sevaCategory ?? "not recorded (pre-tracking)",
      sevaSubCategorySent: d.dccRequestPayload?.sevaSubCategory ?? "not recorded (pre-tracking)",
      sevaSubCategoryCodeSent: d.dccRequestPayload?.sevaSubCategoryCode ?? "not recorded (pre-tracking)",
      createdAt: d.createdAt,
    }));

    response(res, 200, "DCC seva codes report fetched", {
      results,
      pagination: {
        total,
        page: Number(page),
        pages: Math.ceil(total / Number(pageSize)),
      },
    });
  }),
);

dashboardRouter.get(
  "/reports/funders-with-order-id",
  verifyToken,
  authorizeRole("admin", "superAdmin"),
  asyncHandlers(async (req, res) => {
    const { fromDate, toDate, status, page = 1, pageSize = 100 } = req.query;

    const donationFilter = {};
    if (status && ["pending", "success", "failed"].includes(status)) {
      donationFilter.status = status;
    }
    if (fromDate || toDate) {
      donationFilter.createdAt = {};
      if (fromDate) donationFilter.createdAt.$gte = istDayStart(fromDate);
      if (toDate) {
        const to = istDayEnd(toDate);
        donationFilter.createdAt.$lte = to;
      }
    }

    const skip = (Number(page) - 1) * Number(pageSize);

    const [donations, total] = await Promise.all([
      Donation.find(donationFilter)
        .select(
          "donorName donorPhone donorEmail amount status createdAt campaigner receiptNumber gatewayPaymentId",
        )
        .populate("campaigner", "name slug")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(pageSize)),
      Donation.countDocuments(donationFilter),
    ]);

    const donationIds = donations.map((d) => d._id);
    const payments = await Payment.find({
      donation: { $in: donationIds },
    }).select("donation gatewayOrderId gatewayPaymentId status");

    const paymentByDonation = {};
    payments.forEach((p) => {
      paymentByDonation[p.donation.toString()] = p;
    });

    const funders = donations.map((d) => {
      const payment = paymentByDonation[d._id.toString()];
      return {
        donationId: d._id,
        donorName: d.donorName,
        donorPhone: d.donorPhone,
        donorEmail: d.donorEmail,
        amount: d.amount,
        donationStatus: d.status,
        campaigner: d.campaigner?.name || null,
        receiptNumber: d.receiptNumber || null,
        gatewayOrderId: payment?.gatewayOrderId || null,
        gatewayPaymentId: payment?.gatewayPaymentId || d.gatewayPaymentId || null,
        paymentStatus: payment?.status || null,
        createdAt: d.createdAt,
      };
    });

    // Totals for the selected date range, per status, independent of the
    // status filter and of pagination — "how much was raised, and from how
    // many donations" for the whole range, not just this page.
    const dateOnly = donationFilter.createdAt
      ? { createdAt: donationFilter.createdAt }
      : {};
    const statusTotals = await Donation.aggregate([
      { $match: dateOnly },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          amount: { $sum: "$amount" },
        },
      },
    ]);
    const totalsByStatus = { success: { count: 0, amount: 0 }, pending: { count: 0, amount: 0 }, failed: { count: 0, amount: 0 } };
    statusTotals.forEach((t) => {
      if (totalsByStatus[t._id]) {
        totalsByStatus[t._id] = { count: t.count, amount: t.amount };
      }
    });

    response(res, 200, "Funders with order ID fetched", {
      totalsByStatus,
      funders,
      pagination: {
        total,
        page: Number(page),
        pages: Math.ceil(total / Number(pageSize)),
      },
    });
  }),
);

dashboardRouter.post(
  "/verify-orders",
  verifyToken,
  authorizeRole("admin", "superAdmin"),
  asyncHandlers(async (req, res) => {
    const { orderIds } = req.body;

    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      return response(res, 400, "orderIds array is required");
    }
    if (orderIds.length > 100) {
      return response(res, 400, "Max 100 order IDs per request");
    }

    const checkOrder = async (orderId, attempt = 1) => {
      try {
        // Fetch every payment attempt made under this order — an order
        // can have multiple attempts (failed, then a retry that succeeded)
        const result = await razorpay.orders.fetchPayments(orderId);
        const attempts = result?.items || [];

        if (attempts.length === 0) {
          return { orderId, razorpayStatus: "no_payment_attempted", attempts: [] };
        }

        const captured = attempts.find((p) => p.status === "captured");
        const authorized = attempts.find((p) => p.status === "authorized");
        const best = captured || authorized || attempts[attempts.length - 1];

        return {
          orderId,
          razorpayStatus: best.status,
          gatewayPaymentId: best.id,
          attempts: attempts.map((p) => ({ id: p.id, status: p.status })),
        };
      } catch (err) {
        const statusCode = err?.statusCode || err?.status;
        const razorpayCode = err?.error?.code;
        const isGenuineNotFound =
          (statusCode === 400 || statusCode === 404) &&
          (razorpayCode === "BAD_REQUEST_ERROR" ||
            err?.error?.description?.toLowerCase().includes("does not exist"));

        if (isGenuineNotFound) {
          return { orderId, razorpayStatus: "order_not_found_needs_manual_check", attempts: [] };
        }

        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 300 * attempt));
          return checkOrder(orderId, attempt + 1);
        }

        return { orderId, razorpayStatus: "could_not_verify_transient_error", attempts: [] };
      }
    };

    const BATCH_SIZE = 10;
    const results = [];
    for (let i = 0; i < orderIds.length; i += BATCH_SIZE) {
      const batch = orderIds.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(batch.map((id) => checkOrder(id)));
      results.push(...batchResults);
    }

    response(res, 200, "Orders verified", { results });
  }),
);

dashboardRouter.post(
  "/correct-mismatched-donation",
  verifyToken,
  authorizeRole("admin", "superAdmin"),
  asyncHandlers(async (req, res) => {
    const { donationId } = req.body;

    if (!donationId || !mongoose.isValidObjectId(donationId)) {
      return response(res, 400, "Valid donationId is required");
    }

    const donation = await Donation.findById(donationId);
    if (!donation) {
      return response(res, 404, "Donation not found");
    }
    if (donation.status !== "success") {
      return response(res, 400, "Only 'success' donations can be corrected here", {
        currentStatus: donation.status,
      });
    }

    // Re-verify with Razorpay one more time right before correcting,
    // so we never reverse a donation that's actually fine — and never
    // reverse one just because of a network blip on our side either.
    let livePayment;
    try {
      livePayment = await razorpay.payments.fetch(donation.gatewayPaymentId);
    } catch (err) {
      const statusCode = err?.statusCode || err?.status;
      const razorpayCode = err?.error?.code;
      const isGenuineNotFound =
        (statusCode === 400 || statusCode === 404) &&
        (razorpayCode === "BAD_REQUEST_ERROR" ||
          err?.error?.description?.toLowerCase().includes("does not exist"));

      if (isGenuineNotFound) {
        // A payment ID that genuinely doesn't exist on Razorpay is almost
        // always OUR data problem (wrong API key/mode, corrupted ID) —
        // it is NOT proof the donation itself was fake. Refuse to
        // auto-reverse; this needs a human to check the Razorpay
        // dashboard directly and the RAZORPAY_API_KEY/KEY_SECRET mode
        // (test vs live) before anything is touched.
        return response(
          res,
          409,
          `Razorpay has no record of payment ${donation.gatewayPaymentId}. This usually means a test/live API key mismatch or a data issue on our side — NOT proof the donation is invalid. Please verify manually in the Razorpay dashboard before taking any action. No changes were made.`,
        );
      }

      // Rate limit, timeout, or auth issue — refuse to touch the
      // donation rather than risk reversing a valid one incorrectly.
      return response(
        res,
        503,
        `Could not verify with Razorpay right now (${err?.error?.description || err.message}). Please try again — no changes were made.`,
      );
    }

    if (livePayment.status === "captured" || livePayment.status === "authorized") {
      return response(res, 200, "Razorpay now confirms this payment is captured — no correction needed", {
        razorpayStatus: livePayment.status,
      });
    }

    // Reverse the raised amount exactly as it was added, then mark failed.
    if (donation.campaign) {
      await Campaign.findByIdAndUpdate(donation.campaign, {
        $inc: { raisedAmount: -donation.amount },
      });
    }
    if (donation.campaigner) {
      await Campaigner.findByIdAndUpdate(donation.campaigner, {
        $inc: { raisedAmount: -donation.amount },
      });
    }

    donation.status = "failed";
    await donation.save();

    await Payment.findOneAndUpdate(
      { donation: donation._id },
      { status: "failed" },
    );

    response(res, 200, "Donation corrected: marked failed and raised amount reversed", {
      donationId: donation._id,
      amountReversed: donation.amount,
      razorpayStatus: livePayment?.status || "not_found",
    });
  }),
);

dashboardRouter.get(
  "/audit-donations",
  verifyToken,
  authorizeRole("admin", "superAdmin"),
  asyncHandlers(async (req, res) => {
    const { fromDate, toDate, limit = 100, page = 1 } = req.query;
    const safeLimit = Math.min(Number(limit) || 100, 500);
    const skip = (Number(page) - 1) * safeLimit;

    const filter = { status: "success", gatewayPaymentId: { $exists: true, $ne: null } };
    if (fromDate || toDate) {
      filter.createdAt = {};
      if (fromDate) filter.createdAt.$gte = istDayStart(fromDate);
      if (toDate) {
        const to = istDayEnd(toDate);
        filter.createdAt.$lte = to;
      }
    }

    // Total count of ALL success donations matching the filter, regardless
    // of the page/limit — so the admin knows exactly how much of their
    // history has actually been checked vs how much remains.
    const totalMatching = await Donation.countDocuments(filter);

    const donations = await Donation.find(filter)
      .select("donorName donorPhone amount gatewayPaymentId createdAt campaigner receiptNumber")
      .populate("campaigner", "name")
      .sort({ createdAt: 1 }) // oldest first, so a full sweep is deterministic across pages
      .skip(skip)
      .limit(safeLimit);

    const mismatches = [];
    let checked = 0;
    const errors = [];

    const fetchWithRetry = async (paymentId, attempt = 1) => {
      try {
        return await razorpay.payments.fetch(paymentId);
      } catch (err) {
        const statusCode = err?.statusCode || err?.status;
        const razorpayCode = err?.error?.code;

        // A genuine "no such payment" is a 400/404 with BAD_REQUEST_ERROR
        // and a description mentioning the id — this is the only case
        // that should ever be treated as a real mismatch.
        const isGenuineNotFound =
          (statusCode === 400 || statusCode === 404) &&
          (razorpayCode === "BAD_REQUEST_ERROR" ||
            err?.error?.description?.toLowerCase().includes("does not exist"));

        if (isGenuineNotFound) {
          const notFoundError = new Error("Payment does not exist on Razorpay");
          notFoundError.isGenuineNotFound = true;
          throw notFoundError;
        }

        // Anything else (network blip, rate limit 429, timeout, auth issue)
        // is transient/infrastructure — retry a couple of times before
        // giving up, and never label it as "not found".
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 300 * attempt));
          return fetchWithRetry(paymentId, attempt + 1);
        }

        const transientError = new Error(
          `Could not verify with Razorpay after ${attempt} attempts: ${err?.error?.description || err.message}`,
        );
        transientError.isTransient = true;
        throw transientError;
      }
    };

    const checkOne = async (donation) => {
      try {
        const livePayment = await fetchWithRetry(donation.gatewayPaymentId);
        checked++;
        if (livePayment.status !== "captured" && livePayment.status !== "authorized") {
          return {
            donationId: donation._id,
            donorName: donation.donorName,
            amount: donation.amount,
            campaigner: donation.campaigner?.name,
            receiptNumber: donation.receiptNumber,
            gatewayPaymentId: donation.gatewayPaymentId,
            razorpayStatus: livePayment.status,
            createdAt: donation.createdAt,
          };
        }
        return null;
      } catch (err) {
        if (err.isGenuineNotFound) {
          return {
            donationId: donation._id,
            donorName: donation.donorName,
            amount: donation.amount,
            campaigner: donation.campaigner?.name,
            receiptNumber: donation.receiptNumber,
            gatewayPaymentId: donation.gatewayPaymentId,
            razorpayStatus: "NEEDS_MANUAL_CHECK_NOT_ON_RAZORPAY",
            needsManualCheck: true,
            createdAt: donation.createdAt,
          };
        }

        // Transient failure — don't flag it as a mismatch, surface it
        // separately so it can be re-checked, not mistaken for fraud.
        errors.push({
          donationId: donation._id,
          donorName: donation.donorName,
          gatewayPaymentId: donation.gatewayPaymentId,
          error: err.message,
        });
        return null;
      }
    };

    // Check in batches of 10 in parallel — Razorpay API is fast enough
    // for this, and it keeps the whole audit well under a minute even
    // for a few hundred donations.
    const BATCH_SIZE = 10;
    for (let i = 0; i < donations.length; i += BATCH_SIZE) {
      const batch = donations.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(batch.map(checkOne));
      mismatches.push(...results.filter(Boolean));
    }

    const totalPages = Math.ceil(totalMatching / safeLimit);

    response(res, 200, "Audit complete", {
      totalChecked: checked,
      totalMismatches: mismatches.length,
      mismatches,
      transientErrors: errors,
      // Coverage info — critical so the admin knows this audit didn't
      // silently skip most of their history.
      totalMatchingSuccessDonations: totalMatching,
      currentPage: Number(page),
      totalPages,
      isFullyCovered: Number(page) >= totalPages,
    });
  }),
);

dashboardRouter.get(
  "/donations-with-order-id-as-payment-id",
  verifyToken,
  authorizeRole("admin", "superAdmin"),
  asyncHandlers(async (req, res) => {
    // Finds every donation where gatewayPaymentId was wrongly stored
    // as an order ID (starts with "order_") instead of a real payment
    // ID (starts with "pay_"). These are exactly the records that
    // could have been marked success without ever being verified
    // against a real Razorpay payment.
    const affected = await Donation.find({
      gatewayPaymentId: { $regex: /^order_/ },
    })
      .populate("campaigner", "name slug")
      .sort({ createdAt: -1 })
      .select(
        "donorName donorPhone donorEmail amount status createdAt campaigner receiptNumber gatewayPaymentId",
      );

    response(res, 200, "Donations with order ID stored as payment ID", affected);
  }),
);

dashboardRouter.get(
  "/pending-donations",
  verifyToken,
  authorizeRole("admin", "superAdmin"),
  asyncHandlers(async (req, res) => {
    const unresolved = await Donation.find({
      status: { $in: ["pending", "failed"] },
    })
      .populate("campaigner", "name slug")
      .sort({ createdAt: -1 })
      .limit(100)
      .select("donorName donorPhone amount status createdAt campaigner");

    response(res, 200, "Pending/failed donations fetched", unresolved);
  }),
);

dashboardRouter.get(
  "/donation-lookup/:donationId",
  verifyToken,
  authorizeRole("admin", "superAdmin"),
  asyncHandlers(async (req, res) => {
    const { donationId } = req.params;

    if (!mongoose.isValidObjectId(donationId)) {
      return response(res, 400, "Invalid donationId");
    }

    const donation = await Donation.findById(donationId)
      .populate("campaigner", "name slug")
      .select(
        "donorName donorPhone donorEmail amount status createdAt campaigner receiptNumber gatewayPaymentId",
      );

    if (!donation) {
      return response(res, 404, "Donation not found");
    }

    const paymentDoc = await Payment.findOne({
      donation: donation._id,
    }).select("gatewayOrderId status");

    response(res, 200, "Donation found", { donation, payment: paymentDoc });
  }),
);

dashboardRouter.post(
  "/reconcile-donation",
  verifyToken,
  authorizeRole("admin", "superAdmin"),
  asyncHandlers(async (req, res) => {
    const { donationId, paymentId } = req.body;

    if (!donationId || !paymentId) {
      return response(res, 400, "donationId and paymentId are required");
    }
    if (!mongoose.isValidObjectId(donationId)) {
      return response(res, 400, "Invalid donationId");
    }

    // Hard guard: never allow an order_xxx ID to be used where a
    // payment_id is required. This was the exact mistake that let
    // failed transactions get recorded as successful — receipts
    // created and WhatsApp sent for payments that never actually
    // succeeded. A Razorpay payment ID always starts with "pay_".
    if (!/^pay_[A-Za-z0-9]+$/.test(paymentId.trim())) {
      return response(
        res,
        400,
        `"${paymentId}" is not a valid Razorpay payment ID. It must start with "pay_" — never use the order ID (starts with "order_") here.`,
      );
    }

    const donation = await Donation.findById(donationId);
    if (!donation) {
      return response(res, 404, "Donation not found");
    }
    if (donation.status === "success") {
      return response(res, 200, "Donation already captured", { status: donation.status });
    }

    const paymentDoc = await Payment.findOne({ donation: donation._id });
    if (!paymentDoc?.gatewayOrderId) {
      return response(res, 404, "Payment record not found for this donation");
    }

    const result = await capturePaymentService({
      gatewayOrderId: paymentDoc.gatewayOrderId,
      gatewayPaymentId: paymentId,
      rawResponse: { id: paymentId, order_id: paymentDoc.gatewayOrderId },
      donationId: donation._id.toString(),
    });

    const updated = await Donation.findById(donationId).select(
      "status receiptNumber dccDataSentAt amount donorName",
    );

    response(res, 200, result.message, updated);
  }),
);

// Check pending online donations against Razorpay. apply:false only
// reports; apply:true marks captured ones success (receipt sent) and
// all-failed ones failed (nothing sent). Pass the donationIds from a report
// to apply exactly what was reviewed; each is re-checked live first.
dashboardRouter.post(
  "/reconcile-pending",
  verifyToken,
  authorizeRole("admin", "superAdmin"),
  asyncHandlers(async (req, res) => {
    const { apply, donationIds, before, limit, includeFailed } = req.body ?? {};

    if (apply === true && (!Array.isArray(donationIds) || donationIds.length === 0)) {
      return response(res, 400, "Run a check first and apply its donationIds");
    }

    const result = await reconcilePendingDonations({
      apply: apply === true,
      donationIds,
      before,
      limit: Math.min(Number(limit) || 50, 100),
      includeFailed: includeFailed === true,
    });

    response(
      res,
      200,
      `${apply === true ? "Reconciled" : "Checked"} ${result.checked} pending donations`,
      result,
    );
  }),
);

// Razorpay webhook deliveries over the last 24 hours, for spotting a
// misconfigured secret or URL before Razorpay disables the webhook.
dashboardRouter.get(
  "/webhook-health",
  verifyToken,
  authorizeRole("admin", "superAdmin"),
  asyncHandlers(async (req, res) => {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [recent, last24h, lastProcessed] = await Promise.all([
      WebhookLog.find({}).sort({ receivedAt: -1 }).limit(30).lean(),
      WebhookLog.find({ receivedAt: { $gte: since } }).select("outcome httpStatus").lean(),
      WebhookLog.findOne({ outcome: { $in: ["ok", "already_processed"] } })
        .sort({ receivedAt: -1 })
        .select("receivedAt event paymentId")
        .lean(),
    ]);

    const counts = {};
    for (const row of last24h) counts[row.outcome || "unknown"] = (counts[row.outcome || "unknown"] || 0) + 1;

    const secretsConfigured = (process.env.RAZORPAY_WEBHOOK_SECRET || "")
      .split(",")
      .filter((secret) => secret.trim()).length;

    response(res, 200, "Webhook health", {
      secretsConfigured,
      lastReceivedAt: recent[0]?.receivedAt ?? null,
      lastProcessed,
      last24h: { total: last24h.length, counts },
      recent,
    });
  }),
);

export default dashboardRouter;
