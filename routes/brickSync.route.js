import express from "express";
import { verifyToken } from "../middlewares/verifyToken.middleware.js";
import { onlyAdmin } from "../middlewares/onlyAdmin.middleware.js";
import {
  getBrickSyncStatus,
  runBrickSync,
  setBrickSyncEnabled,
} from "../services/brickSync.service.js";
import { asyncHandlers } from "../utils/handlers.js";
import { response } from "../utils/response.js";

const brickSyncRouter = express.Router();

brickSyncRouter.use(verifyToken, onlyAdmin);

brickSyncRouter.get(
  "/",
  asyncHandlers(async (req, res) => {
    response(res, 200, "Brick printing status", await getBrickSyncStatus());
  }),
);

brickSyncRouter.patch(
  "/",
  asyncHandlers(async (req, res) => {
    const status = await setBrickSyncEnabled(req.body?.enabled);
    response(
      res,
      200,
      `Brick printing turned ${status.enabled ? "on" : "off"}`,
      status,
    );
  }),
);

brickSyncRouter.post(
  "/run",
  asyncHandlers(async (req, res) => {
    const summary = await runBrickSync();
    if (!summary) {
      return response(res, 409, "Brick printing is off or already sending");
    }
    if (summary.error) {
      return response(res, 502, `Could not send to DRM: ${summary.error}`);
    }
    response(
      res,
      200,
      `Sent ${summary.added}, already in DRM ${summary.duplicates}, refused ${summary.failed}`,
      await getBrickSyncStatus(),
    );
  }),
);

export default brickSyncRouter;
