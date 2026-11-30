import { getLogger } from "@logtape/logtape";
import { getGlobalScope, setCurrentClient } from "@sentry/core";
import {
  httpIntegration,
  init,
  initOpenTelemetry,
  type NodeClient,
} from "@sentry/node";

const logger = getLogger(["hollo", "sentry"]);

export function configureSentry(dsn?: string): NodeClient | undefined {
  if (dsn == null || dsn.trim() === "") {
    logger.debug("SENTRY_DSN is not provided. Sentry will not be initialized.");
    return;
  }

  const client = init({
    dsn,
    tracesSampleRate: 1.0,
    integrations: [
      httpIntegration({
        // The Auth form body contains the current and new password.
        ignoreRequestBody(url, request) {
          if (request.method !== "POST") return false;
          try {
            const path = decodeURI(new URL(url, "http://localhost").pathname);
            return path === "/auth" || path === "/auth/";
          } catch {
            return false;
          }
        },
      }),
    ],
  });
  if (client == null) {
    logger.error("Failed to initialize Sentry.");
    return;
  }
  getGlobalScope().setClient(client);
  setCurrentClient(client);
  logger.debug("Sentry initialized.");

  initOpenTelemetry(client);
  return client;
}
