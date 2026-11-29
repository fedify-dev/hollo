import { httpIntegration } from "@sentry/node";
import { describe, expect, it, vi } from "vitest";

import { configureSentry } from "./sentry";

vi.mock("@sentry/node", () => ({
  httpIntegration: vi.fn(),
  init: vi.fn(),
  initOpenTelemetry: vi.fn(),
}));

describe("Sentry password change request filtering", () => {
  it("excludes Auth form bodies without excluding unrelated requests", () => {
    configureSentry("https://test@example.com/1");
    const { ignoreRequestBody } = vi.mocked(httpIntegration).mock.calls[0][0]!;

    expect(ignoreRequestBody?.("/auth", { method: "POST" })).toBe(true);
    expect(ignoreRequestBody?.("/auth/?apps=2", { method: "POST" })).toBe(true);
    expect(ignoreRequestBody?.("/%61uth", { method: "POST" })).toBe(true);
    expect(ignoreRequestBody?.("/auth", { method: "GET" })).toBe(false);
    expect(ignoreRequestBody?.("/auth/2fa", { method: "POST" })).toBe(false);
  });
});
