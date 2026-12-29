import mongoose from "mongoose";

// One document: the admin's "push to brick printing" switch and its last run.
const brickSyncSchema = new mongoose.Schema(
  {
    key: { type: String, unique: true, default: "brick-printing" },
    enabled: { type: Boolean, default: false },
    // Only donations made after the switch was last turned on are sent.
    enabledAt: Date,
    nextRunAt: Date,
    // Held while a run is in progress, so two runs never overlap.
    lockedUntil: Date,
    lastRunAt: Date,
    lastResult: Object,
  },
  { timestamps: true, versionKey: false },
);

const BrickSync = mongoose.model("BrickSync", brickSyncSchema);

export default BrickSync;
