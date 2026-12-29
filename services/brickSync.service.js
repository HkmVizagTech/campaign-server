import axios from "axios";
import BrickSync from "../models/brickSync.model.js";
import Donation from "../models/donation.model.js";
import "../models/campaigner.model.js";
import "../models/templeDevote.model.js";
import "../models/seva.model.js";
import { AppError } from "../utils/AppError.js";

// Sends successful donations to DRM's "Bricks to print" list.
// DRM ignores a record it already holds (matched on receipt number), so
// sending the same donation again after a timeout is safe.

const KEY = "brick-printing";
const DEFAULT_URL =
  "https://drm.harekrishnavizag.org/api/integrations/dcc/bricks";
// DRM refuses anything below one brick.
const MIN_AMOUNT = 1500;
const INTERVAL_MS = 3 * 60 * 60 * 1000;
const TICK_MS = 10 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const BATCH_SIZE = 100;
const MAX_PER_RUN = 1000;

const apiKey = () => process.env.DRM_BRICK_API_KEY?.trim();

const getSetting = () =>
  BrickSync.findOneAndUpdate(
    { key: KEY },
    { $setOnInsert: { key: KEY } },
    { upsert: true, returnDocument: "after" },
  );

const eligibleFilter = (enabledAt) => ({
  status: "success",
  createdAt: { $gte: enabledAt },
  amount: { $gte: MIN_AMOUNT },
  "brickSync.sentAt": null,
  // Anonymous donors are not printed unless they named someone to honour.
  $or: [
    { isAnonymous: { $ne: true } },
    { "inHonorOf.name": { $nin: [null, ""] } },
  ],
});

// DRM knows brick, square and mandir. An entered amount with no seva is
// Mandir Nirman Seva; a golden brick is filed as a brick.
export const sevaKind = (seva) => {
  if (!seva) return "mandir";
  const text = `${seva.sevaCategory} ${seva.sevaSubCategory}`;
  if (/brick/i.test(text)) return "brick";
  if (/square|sq\.? ?f/i.test(text)) return "square";
  if (/mandir/i.test(text)) return "mandir";
  return null;
};

const toRecord = (donation) => ({
  name: donation.donorName,
  phone: donation.donorPhone,
  receipt_number: donation.receiptNumber,
  devotee_code: donation.campaigner?.templeDevoteInTouch?.shortForm || "",
  amount: donation.amount,
  seva: sevaKind(donation.seva),
  ...(donation.inHonorOf?.name && { print_name: donation.inHonorOf.name }),
});

const findEligible = (enabledAt) =>
  Donation.find({
    ...eligibleFilter(enabledAt),
    // The receipt number is what stops DRM adding a donation twice.
    receiptNumber: { $nin: [null, ""] },
  })
    .populate("seva", "sevaCategory sevaSubCategory")
    .populate({
      path: "campaigner",
      select: "templeDevoteInTouch",
      populate: { path: "templeDevoteInTouch", select: "shortForm" },
    })
    .sort({ createdAt: 1 })
    .limit(MAX_PER_RUN);

const sendBatch = async (donations) => {
  const response = await axios.post(
    process.env.DRM_BRICK_API_URL || DEFAULT_URL,
    { records: donations.map(toRecord) },
    {
      headers: { "X-Api-Key": apiKey() },
      timeout: 120000,
      // 422 means every record was refused; the reasons are in the body.
      validateStatus: (status) => status === 200 || status === 422,
    },
  );

  const results = response.data?.results;
  if (!Array.isArray(results)) throw new Error("DRM sent an unexpected reply");

  const counts = { added: 0, duplicates: 0, failed: 0 };
  const writes = results.map((result) => {
    const _id = donations[result.index]._id;
    if (result.status === "added" || result.status === "duplicate") {
      counts[result.status === "added" ? "added" : "duplicates"] += 1;
      return {
        updateOne: {
          filter: { _id },
          update: {
            $set: { brickSync: { sentAt: new Date(), ref: result.ref } },
          },
        },
      };
    }
    counts.failed += 1;
    return {
      updateOne: {
        filter: { _id },
        update: { $set: { brickSync: { error: result.error } } },
      },
    };
  });
  if (writes.length) await Donation.bulkWrite(writes);

  return counts;
};

// scheduled: run only when the 3-hour slot is due. Otherwise ("Send now")
// run immediately. Either way nothing is sent while the switch is off.
export const runBrickSync = async ({ scheduled = false } = {}) => {
  if (!apiKey()) return null;

  const now = new Date();
  const setting = await BrickSync.findOneAndUpdate(
    {
      key: KEY,
      enabled: true,
      $and: [
        { $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] },
        ...(scheduled ? [{ nextRunAt: { $lte: now } }] : []),
      ],
    },
    {
      $set: {
        lockedUntil: new Date(now.getTime() + LOCK_MS),
        nextRunAt: new Date(now.getTime() + INTERVAL_MS),
      },
    },
    { returnDocument: "after" },
  );
  if (!setting) return null;

  const summary = { added: 0, duplicates: 0, failed: 0 };
  try {
    const donations = (await findEligible(setting.enabledAt)).filter((d) =>
      sevaKind(d.seva),
    );

    for (let i = 0; i < donations.length; i += BATCH_SIZE) {
      // Stop at once if the switch is turned off part-way.
      if (!(await BrickSync.exists({ key: KEY, enabled: true }))) break;
      const counts = await sendBatch(donations.slice(i, i + BATCH_SIZE));
      for (const name of Object.keys(summary)) summary[name] += counts[name];
    }
  } catch (error) {
    const status = error.response?.status;
    summary.error = status ? `DRM answered ${status}` : error.message;
    console.error("Brick printing sync failed:", summary.error);
  } finally {
    await BrickSync.updateOne(
      { key: KEY },
      { $set: { lockedUntil: null, lastRunAt: new Date(), lastResult: summary } },
    );
  }

  return summary;
};

export const startBrickSyncSchedule = () => {
  const tick = () =>
    runBrickSync({ scheduled: true }).catch((error) =>
      console.error("Brick printing sync failed:", error.message),
    );
  tick();
  setInterval(tick, TICK_MS).unref();
};

export const getBrickSyncStatus = async () => {
  const setting = await getSetting();
  const counting = setting.enabled && setting.enabledAt;
  const unsent = counting ? eligibleFilter(setting.enabledAt) : null;

  const [waiting, awaitingReceipt, problems] = counting
    ? await Promise.all([
        Donation.countDocuments({
          ...unsent,
          receiptNumber: { $nin: [null, ""] },
        }),
        Donation.countDocuments({ ...unsent, receiptNumber: { $in: [null, ""] } }),
        Donation.find({ ...unsent, "brickSync.error": { $ne: null } })
          .sort({ createdAt: -1 })
          .limit(20)
          .select("donorName amount brickSync.error"),
      ])
    : [0, 0, []];

  return {
    enabled: setting.enabled,
    configured: Boolean(apiKey()),
    intervalHours: INTERVAL_MS / 3600000,
    minAmount: MIN_AMOUNT,
    enabledAt: setting.enabledAt,
    nextRunAt: setting.enabled ? setting.nextRunAt : null,
    lastRunAt: setting.lastRunAt,
    lastResult: setting.lastResult,
    waiting,
    awaitingReceipt,
    problems: problems.map((d) => ({
      id: d._id,
      donorName: d.donorName,
      amount: d.amount,
      error: d.brickSync.error,
    })),
  };
};

export const setBrickSyncEnabled = async (enabled) => {
  if (typeof enabled !== "boolean") {
    throw new AppError("enabled must be true or false", 400);
  }
  if (enabled && !apiKey()) {
    throw new AppError("DRM_BRICK_API_KEY is not set on the server", 400);
  }

  const setting = await getSetting();
  if (setting.enabled !== enabled) {
    setting.enabled = enabled;
    if (enabled) {
      setting.enabledAt = new Date();
      setting.nextRunAt = new Date(Date.now() + INTERVAL_MS);
    }
    await setting.save();
  }

  return getBrickSyncStatus();
};
