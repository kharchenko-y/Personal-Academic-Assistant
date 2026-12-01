import assert from "node:assert/strict";
import test from "node:test";
import { assertGoogleCalendarPromotionOfflineBoundary } from "../src/academic/google-calendar-production-promotion.js";

test("Calendar production promotion requires halt mode", () => {
  assert.throws(() => assertGoogleCalendarPromotionOfflineBoundary({
    JARVIS_OPERATION_MODE: "read_only",
    JARVIS_ALLOW_NETWORK: "false",
  }), (error) => error.code === "unsafe_operation_mode");
});

test("Calendar production promotion requires networking disabled", () => {
  assert.throws(() => assertGoogleCalendarPromotionOfflineBoundary({
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "true",
  }), (error) => error.code === "network_not_disabled");
});

test("Calendar production promotion forbids provider credentials", () => {
  assert.throws(() => assertGoogleCalendarPromotionOfflineBoundary({
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    GOOGLE_CALENDAR_REFRESH_TOKEN: "not-a-real-token",
  }), (error) => error.code === "provider_credentials_present");
});
