import type { RequestHandler } from "express";
import type { ControlDeps } from "../../../services/campaigns/ports.js";

/** What the bearer-protected v1 routers are built from. Tests override any part. */
export interface V1RouterOptions {
  deps: ControlDeps;
  requireAuth: RequestHandler;
  /** Throttles POST /dispatch per user (rate-limiter.ts DISPATCH_POLICY). */
  dispatchLimiter: RequestHandler;
  /** Throttles POST /test-send per user (rate-limiter.ts TEST_SEND_POLICY). */
  testSendLimiter: RequestHandler;
  /** Throttles POST /auth/login per email+IP, then per email (rate-limiter.ts LOGIN_POLICIES). */
  loginLimiter: RequestHandler[];
  /** Throttles POST /campaigns/:id/recipients/upload per user (rate-limiter.ts UPLOAD_POLICY). */
  uploadLimiter: RequestHandler;
}
