import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it } from "vitest";

import { cleanDatabase } from "../tests/helpers";
import { createAccount } from "../tests/helpers/oauth";
import {
  authenticateMcpOAuthToken,
  exchangeMcpOAuthGrant,
  issueMcpOAuthGrant,
  revokeMcpOAuthToken,
} from "./mcp-oauth-credentials";

const resource = new URL("https://hollo.test/mcp");
const verifier = "a".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const clientId = "test-client";
const redirectUri = "https://client.test/callback";

describe("MCP OAuth credential storage", () => {
  beforeEach(cleanDatabase);

  it("binds code redemption to the client, resource, callback and verifier", async () => {
    const { id: accountOwnerId } = await createAccount();
    const code = await issueMcpOAuthGrant({
      accountOwnerId,
      clientId,
      redirectUri,
      resource: resource.href,
      challenge,
      scopes: ["mcp:timelines"],
    });
    const input = {
      code,
      verifier,
      clientId,
      redirectUri,
      resource: resource.href,
    };
    for (const override of [
      { verifier: "b".repeat(43) },
      { clientId: "another-client" },
      { redirectUri: `${redirectUri}/another` },
      { resource: "https://hollo.test/api" },
    ]) {
      expect(await exchangeMcpOAuthGrant({ ...input, ...override })).toBeNull();
    }

    const results = await Promise.all([
      exchangeMcpOAuthGrant(input),
      exchangeMcpOAuthGrant(input),
    ]);
    expect(results.filter((result) => result != null)).toHaveLength(1);
    const issued = results.find((result) => result != null)!;
    const request = new Request(resource, {
      headers: { Authorization: `Bearer ${issued.accessToken}` },
    });
    expect(await authenticateMcpOAuthToken(request, resource)).toMatchObject({
      clientId,
      scopes: ["mcp:timelines"],
      extra: { accountOwnerId },
    });
    expect(
      await authenticateMcpOAuthToken(
        request,
        new URL("https://another.example/mcp"),
      ),
    ).toBeNull();
    await revokeMcpOAuthToken(issued.accessToken, "another-client", resource);
    expect(await authenticateMcpOAuthToken(request, resource)).not.toBeNull();
    await revokeMcpOAuthToken(issued.accessToken, clientId, resource);
    expect(await authenticateMcpOAuthToken(request, resource)).toBeNull();
  });
});
