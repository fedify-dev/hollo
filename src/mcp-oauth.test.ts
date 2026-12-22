import { createHash } from "node:crypto";

import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";

import { cleanDatabase } from "../tests/helpers";
import { createAccount } from "../tests/helpers/oauth";
import { getLoginCookie } from "../tests/helpers/web";
import { db } from "./db";
import { mountMcp } from "./mcp";
import { createMcpOAuth } from "./mcp-oauth";
import { authenticateMcpOAuthToken } from "./mcp-oauth-credentials";
import mcpSettings from "./pages/mcp-settings";
import { mcpOAuthClients, mcpOAuthGrants, posts } from "./schema";
import { uuidv7 } from "./uuid";

const origin = "https://hollo.test";
const issuer = `${origin}/oauth/mcp`;
const resource = `${origin}/mcp`;
const callback = "https://client.test/callback?client=one%20two";
const verifier = "a".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");

function expectNoFraming(response: Response): void {
  expect(response.headers.get("Content-Security-Policy")).toBe(
    "frame-ancestors 'none'",
  );
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
}

const app = new Hono().route("/", createMcpOAuth(origin));
app.route("/settings/mcp", mcpSettings);
mountMcp(app, { webOrigin: origin, authenticate: authenticateMcpOAuthToken });

describe("MCP OAuth issuer", () => {
  beforeEach(cleanDatabase);

  it.each([
    "http://127.0.0.1",
    "http://[::1]",
    "http://localhost",
    "HTTP://localhost",
  ])(
    "accepts a published loopback callback on an ephemeral port (%s)",
    async (authority) => {
      const clientId = "https://client.test/metadata.json";
      const publishedCallback = `${authority}/callback`;
      const callback = `${authority}:53268/callback`;
      const host = new URL(callback).hostname;
      const account = await createAccount();
      const secondAccount = await createAccount({ username: "second" });
      const issuerApp = createMcpOAuth(origin, async (id) =>
        id === clientId
          ? { name: "Published client", redirectUris: [publishedCallback] }
          : null,
      );
      const meta = await issuerApp.request(
        "/.well-known/oauth-authorization-server/oauth/mcp",
      );
      expect(await meta.json()).toMatchObject({
        client_id_metadata_document_supported: true,
      });
      const cookie = await getLoginCookie();
      const params = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: callback,
        resource,
        scope: "mcp:read mcp:followers mcp:direct",
        code_challenge: challenge,
        code_challenge_method: "S256",
      });
      const headers = { Cookie: cookie, "Sec-Fetch-Site": "same-origin" };
      const consent = await issuerApp.request(
        `/oauth/mcp/authorize?${params}`,
        {
          headers,
        },
      );
      expect(consent.status).toBe(200);
      expectNoFraming(consent);
      const markup = await consent.text();
      expect(markup).toContain("Published client");
      expect(markup).toContain(`<code>${clientId}</code>`);
      expect(markup).toContain("Choose an account to authorize");
      expect(markup).toContain("Test: hollo");
      expect(markup).toContain("@second@hollo.test");
      const accountInputs = markup
        .match(/<input\b[^>]*>/g)
        ?.filter((item) => item.includes('name="account"'));
      expect(accountInputs).toHaveLength(2);
      expect(accountInputs?.[0]).toContain(`value="${account.id}"`);
      expect(accountInputs?.[0]).toContain('type="radio"');
      expect(accountInputs?.[0]).toContain("checked");
      expect(accountInputs?.[1]).toContain(`value="${secondAccount.id}"`);
      expect(accountInputs?.[1]).not.toContain("checked");
      for (const scope of ["mcp:followers", "mcp:direct"]) {
        const inputs = markup
          .match(/<input\b[^>]*>/g)
          ?.filter((item) => item.includes(`value="${scope}"`));
        expect(inputs).toHaveLength(1);
        expect(inputs?.[0]).toContain('type="checkbox"');
        expect(inputs?.[0]).toContain('name="protected_scopes"');
        expect(inputs?.[0]).not.toMatch(/\s(?:checked|disabled)(?:[=\s/>])/);
      }
      const decision = await issuerApp.request(
        `/oauth/mcp/authorize?${params}`,
        {
          method: "POST",
          headers,
          body: new URLSearchParams({
            decision: "allow",
            account: secondAccount.id,
            ...(host === "[::1]" ? { protected_scopes: "mcp:direct" } : {}),
          }),
        },
      );
      expect(decision.status).toBe(303);
      expectNoFraming(decision);
      const redirect = new URL(decision.headers.get("Location")!);
      expect(`${redirect.origin}${redirect.pathname}`).toBe(
        new URL(callback).href,
      );
      for (const unregistered of [
        `${callback}/unregistered`,
        `${callback}?unregistered=true`,
        `http://${host === "localhost" ? "127.0.0.1" : "localhost"}:53268/callback`,
        `https://${host}:53268/callback`,
      ]) {
        params.set("redirect_uri", unregistered);
        const rejected = await issuerApp.request(
          `/oauth/mcp/authorize?${params}`,
          {
            headers,
          },
        );
        expect(rejected.status).toBe(400);
        expectNoFraming(rejected);
        expect(rejected.headers.get("Location")).toBeNull();
      }

      const requestToken = (redirectUri: string) =>
        issuerApp.request("/oauth/mcp/token", {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: clientId,
            code: redirect.searchParams.get("code")!,
            redirect_uri: redirectUri,
            resource,
            code_verifier: verifier,
          }),
        });
      const wrongPort = await requestToken(publishedCallback);
      expect(wrongPort.status).toBe(400);
      expect(await wrongPort.json()).toEqual({ error: "invalid_grant" });
      const token = await requestToken(callback);
      expect(token.status).toBe(200);
      const body = await token.json();
      expect(body).not.toHaveProperty("refresh_token");
      expect(body).toMatchObject({
        scope: host === "[::1]" ? "mcp:read mcp:direct" : "mcp:read",
      });
      expect(
        await authenticateMcpOAuthToken(
          new Request(resource, {
            headers: { Authorization: `Bearer ${body.access_token}` },
          }),
          new URL(resource),
        ),
      ).toMatchObject({ extra: { accountOwnerId: secondAccount.id } });
    },
  );

  it("issues an opt-in thread scope only after both direct message choices are approved", async () => {
    await createAccount();
    const owner = await createAccount({ username: "second" });
    const clientId = uuidv7();
    await db.insert(mcpOAuthClients).values({
      id: clientId,
      name: "Thread client",
      redirectUris: [callback],
    });
    const scopes = ["mcp:read", "mcp:direct", "mcp:direct-thread"];
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: callback,
      resource,
      scope: scopes.join(" "),
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "thread-consent",
    });
    const headers = {
      Cookie: await getLoginCookie(),
      "Sec-Fetch-Site": "same-origin",
    };
    const consent = async (method: "GET" | "POST", selected: string[] = []) => {
      const body = new URLSearchParams({
        decision: "allow",
        idle_days: "30",
        maximum_days: "90",
        account: owner.id,
      });
      for (const scope of selected) body.append("protected_scopes", scope);
      return await app.request(`${issuer}/authorize?${query}`, {
        method,
        headers,
        body: method === "POST" ? body : undefined,
      });
    };
    const threadInput = (markup: string) =>
      markup
        .match(/<input\b[^>]*>/g)
        ?.find((input) => input.includes('value="mcp:direct-thread"'));

    query.set("scope", "mcp:read mcp:direct-thread");
    for (const method of ["GET", "POST"] as const) {
      const invalid = await consent(method);
      expect(invalid.status).toBe(303);
      expect(
        new URL(invalid.headers.get("Location")!).searchParams.get("error"),
      ).toBe("invalid_scope");
    }
    query.set("scope", "mcp:read mcp:direct");
    expect(threadInput(await (await consent("GET")).text())).toBeUndefined();
    query.set("scope", scopes.join(" "));
    const initial = threadInput(await (await consent("GET")).text());
    expect(initial).toContain('name="protected_scopes"');
    expect(initial).not.toMatch(/\schecked(?:[=\s/>])/);
    const rejected = await consent("POST", ["mcp:direct-thread"]);
    expect(rejected.status).toBe(400);
    expect(rejected.headers.get("Cache-Control")).toBe("no-store");
    expectNoFraming(rejected);
    const markup = await rejected.text();
    expect(markup).toContain("also select the direct message permission.");
    expect(markup).toContain("state=thread-consent");
    expect(
      markup
        .match(/<input\b[^>]*>/g)
        ?.find((input) => input.includes(`value="${owner.id}"`)),
    ).toMatch(/\schecked(?:[=\s/>])/);
    expect(threadInput(markup)).toMatch(/\schecked(?:[=\s/>])/);
    expect(threadInput(markup)).toContain(
      'aria-describedby="consent-direct-thread-help"',
    );
    expect(markup).toContain('id="consent-direct-thread-help" role="alert"');
    expect(await db.select().from(mcpOAuthGrants)).toEqual([]);

    const approve = async (selection: string[]) => {
      const approved = await consent("POST", selection);
      expect(approved.status).toBe(303);
      const code = new URL(approved.headers.get("Location")!).searchParams.get(
        "code",
      )!;
      const response = await app.request(`${issuer}/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          redirect_uri: callback,
          code,
          resource,
          code_verifier: verifier,
        }),
      });
      expect(response.status).toBe(200);
      return await response.json();
    };
    const directOnly = await approve(["mcp:direct"]);
    expect(directOnly.scope).toBe("mcp:read mcp:direct");
    const token = await approve(scopes.slice(1));
    expect(token.scope).toBe(scopes.join(" "));

    const root = uuidv7();
    const child = uuidv7();
    const rootUrl = `${origin}/posts/dm-root`;
    await db.insert(posts).values([
      {
        id: root,
        iri: rootUrl,
        accountId: owner.id,
        type: "Note",
        visibility: "direct",
        published: new Date(),
      },
      {
        id: child,
        iri: `${origin}/posts/dm-child`,
        accountId: owner.id,
        type: "Note",
        visibility: "direct",
        published: new Date(),
        replyTargetId: root,
        inReplyToIri: rootUrl,
      },
    ]);
    const thread = await app.request(resource, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token.access_token}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_thread", arguments: { url: rootUrl } },
      }),
    });
    expect(thread.status).toBe(200);
    const body = await thread.text();
    const payload = thread.headers
      .get("Content-Type")
      ?.startsWith("text/event-stream")
      ? body
          .split(/\r?\n/)
          .find((line) => line.startsWith("data: "))
          ?.slice(6)
      : body;
    expect(JSON.parse(payload ?? "")).toMatchObject({
      result: {
        structuredContent: {
          post: { id: root },
          replies: [{ id: child, reply_to: root }],
        },
      },
    });
  });

  it("publishes a dedicated issuer and authorizes a preregistered client", async () => {
    const account = await createAccount();
    const cookie = await getLoginCookie();
    const headers = { Cookie: cookie, "Sec-Fetch-Site": "same-origin" };
    const register = (requestHeaders: Record<string, string>) =>
      app.request("/settings/mcp/clients", {
        method: "POST",
        headers: requestHeaders,
        body: new URLSearchParams({
          name: "Test client",
          redirectUri: ` ${callback} `,
        }),
      });
    expect((await register({ "Sec-Fetch-Site": "same-origin" })).status).toBe(
      302,
    );
    expect(
      (await register({ ...headers, "Sec-Fetch-Site": "cross-site" })).status,
    ).toBe(403);
    const registered = await register(headers);
    expect(registered.status).toBe(303);
    const [client] = await db.select().from(mcpOAuthClients);
    expect(client.redirectUris).toEqual([callback]);
    const clientId = client.id;
    const meta = await app.request(
      "/.well-known/oauth-authorization-server/oauth/mcp",
    );
    expect(await meta.json()).toMatchObject({
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [
        "mcp:read",
        "mcp:bookmarks",
        "mcp:timelines",
        "mcp:followers",
        "mcp:direct",
        "mcp:direct-thread",
      ],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });
    const query = {
      client_id: clientId,
      redirect_uri: callback,
      resource,
      scope: "mcp:read mcp:bookmarks",
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "client-state",
    };
    const authorize = (params: typeof query) =>
      `/oauth/mcp/authorize?${new URLSearchParams(params)}`;
    const wrongCallback = await app.request(
      authorize({ ...query, redirect_uri: "https://client.test/other" }),
      { headers },
    );
    expect(wrongCallback.status).toBe(400);
    expectNoFraming(wrongCallback);
    expect(wrongCallback.headers.get("Location")).toBeNull();
    for (const [override, expected] of [
      [{ resource: `${origin}/api` }, "invalid_target"],
      [{ scope: "read" }, "invalid_scope"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
    ] as const) {
      const invalid = await app.request(authorize({ ...query, ...override }), {
        headers,
      });
      expect(invalid.status).toBe(303);
      const target = new URL(invalid.headers.get("Location")!);
      expect(target.searchParams.get("error")).toBe(expected);
      expect(target.searchParams.get("state")).toBe("client-state");
      expect(target.searchParams.get("client")).toBe("one two");
    }
    const consent = await app.request(authorize(query), { headers });
    expect(consent.status).toBe(200);
    expectNoFraming(consent);
    expect(await consent.text()).toContain("client.test");
    const withoutCallback = new URLSearchParams(query);
    withoutCallback.delete("redirect_uri");
    expect(
      (
        await app.request(`/oauth/mcp/authorize?${withoutCallback}`, {
          headers,
        })
      ).status,
    ).toBe(200);
    const multiple = createMcpOAuth(origin, async () => ({
      name: "Multiple callbacks",
      redirectUris: [callback, "https://client.test/other"],
    }));
    withoutCallback.set("client_id", "https://client.test/metadata.json");
    const ambiguous = await multiple.request(
      `/oauth/mcp/authorize?${withoutCallback}`,
      { headers },
    );
    expect(ambiguous.status).toBe(400);
    expect(ambiguous.headers.get("Location")).toBeNull();
    for (const scope of [
      "mcp:direct",
      "mcp:followers",
      "mcp:bookmarks mcp:direct",
    ]) {
      const invalid = await app.request(authorize({ ...query, scope }), {
        headers,
      });
      expect(invalid.status).toBe(303);
      expect(
        new URL(invalid.headers.get("Location")!).searchParams.get("error"),
      ).toBe("invalid_scope");
    }
    expect(
      (
        await app.request(
          authorize({ ...query, scope: "mcp:bookmarks mcp:followers" }),
          { headers },
        )
      ).status,
    ).toBe(200);
    const decision = (value: string, requestHeaders = headers) =>
      app.request(authorize(query), {
        method: "POST",
        headers: requestHeaders,
        body: new URLSearchParams({
          decision: value,
          account: account.id,
          idle_days: "30",
          maximum_days: "90",
        }),
      });
    expect((await decision("allow", { ...headers, Cookie: "" })).status).toBe(
      302,
    );
    expect(
      (await decision("allow", { ...headers, "Sec-Fetch-Site": "cross-site" }))
        .status,
    ).toBe(403);
    const deny = await decision("deny");
    expectNoFraming(deny);
    const denied = new URL(deny.headers.get("Location")!);
    expect(denied.href.startsWith(`${callback}&`)).toBe(true);
    expect(denied.searchParams.get("state")).toBe("client-state");
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect(denied.searchParams.has("code")).toBe(false);
    const allow = await decision("allow");
    const approved = new URL(allow.headers.get("Location")!);
    expect(approved.href.startsWith(`${callback}&`)).toBe(true);
    expect(approved.searchParams.get("iss")).toBe(issuer);
    expect(approved.searchParams.get("state")).toBe("client-state");
    const code = approved.searchParams.get("code")!;
    const tokenRequest = (
      additional: Record<string, string> = {},
      omitRedirect = false,
    ) =>
      app.request("/oauth/mcp/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: clientId,
          ...(omitRedirect ? {} : { redirect_uri: callback }),
          resource,
          code_verifier: verifier,
          ...additional,
        }),
      });
    expect(
      (await tokenRequest({ client_secret: "not-supported" })).status,
    ).toBe(400);
    for (const redirectUri of ["not a URL", callback + "\0"]) {
      const malformed = await tokenRequest({ redirect_uri: redirectUri });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toEqual({ error: "invalid_request" });
    }
    const mismatch = await tokenRequest({ code_verifier: "b".repeat(43) });
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toEqual({ error: "invalid_grant" });
    const omittedMismatch = await tokenRequest(
      { code_verifier: "b".repeat(43) },
      true,
    );
    expect(omittedMismatch.status).toBe(400);
    const token = await tokenRequest({}, true);
    expect(token.status).toBe(200);
    expect(token.headers.get("Cache-Control")).toBe("no-store");
    const body = (await token.json()) as {
      access_token: string;
      scope: string;
    };
    expect(body.scope).toBe("mcp:read mcp:bookmarks");
    expect((await tokenRequest()).status).toBe(400);
    const connect = () =>
      app.request("/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${body.access_token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            clientInfo: { name: "test", version: "1" },
            capabilities: {},
          },
        }),
      });
    const connection = await connect();
    expect(connection.status).toBe(200);
    await connection.text();
    const tool = (name: string, version: "2025-11-25" | "2026-07-28") =>
      app.request("/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${body.access_token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "MCP-Protocol-Version": version,
          ...(version === "2026-07-28"
            ? { "Mcp-Method": "tools/call", "Mcp-Name": name }
            : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name,
            arguments: {},
            ...(version === "2026-07-28"
              ? {
                  _meta: {
                    "io.modelcontextprotocol/protocolVersion": version,
                    "io.modelcontextprotocol/clientInfo": {
                      name: "OAuth test",
                      version: "1",
                    },
                    "io.modelcontextprotocol/clientCapabilities": {},
                  },
                }
              : {}),
          },
        }),
      });
    for (const version of ["2025-11-25", "2026-07-28"] as const) {
      const bookmarks = await tool("list_bookmarks", version);
      expect(bookmarks.status).toBe(200);
      expect(await bookmarks.text()).toContain(
        '"structuredContent":{"posts":[],"next_cursor":null}',
      );
      const timelines = await tool("get_timeline", version);
      expect(timelines.status).toBe(403);
      expect(timelines.headers.get("WWW-Authenticate")).toContain(
        'scope="mcp:timelines"',
      );
    }
    const revoke = (additional: Record<string, string> = {}) =>
      app.request("/oauth/mcp/revoke", {
        method: "POST",
        body: new URLSearchParams({
          client_id: clientId,
          token: body.access_token,
          ...additional,
        }),
      });
    expect((await revoke({ client_secret: "not-supported" })).status).toBe(400);
    const revoked = await revoke();
    expect(revoked.status).toBe(200);
    expect((await connect()).status).toBe(401);
  });
});

describe("refreshable MCP OAuth consent and exchange", () => {
  beforeEach(cleanDatabase);

  it("validates the selected periods, rotates within the consent, and revokes without a resource field", async () => {
    const clientId = "https://client.test/metadata.json";
    const owner = await createAccount();
    let supportsRefresh = true;
    const issuerApp = createMcpOAuth(origin, async () => ({
      name: "Refresh client",
      redirectUris: [callback],
      supportsRefresh,
    }));
    const headers = {
      Cookie: await getLoginCookie(),
      "Sec-Fetch-Site": "same-origin",
    };
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: callback,
      resource,
      scope: "mcp:read mcp:followers",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const authorize = `/oauth/mcp/authorize?${query}`;
    const get = await issuerApp.request(authorize, { headers });
    expect(get.status).toBe(200);
    const markup = await get.text();
    expect(markup).toContain('name="idle_days"');
    expect(markup).toContain('value="30"');
    expect(markup).toContain('name="maximum_days"');
    expect(markup).toContain('value="90"');
    const submit = (
      idle_days: string,
      maximum_days: string,
      decision = "allow",
    ) =>
      issuerApp.request(authorize, {
        method: "POST",
        headers,
        body: new URLSearchParams({
          decision,
          account: owner.id,
          idle_days,
          maximum_days,
          protected_scopes: "mcp:followers",
        }),
      });
    const invalid = await submit("31", "30");
    expect(invalid.status).toBe(400);
    const errors = await invalid.text();
    expect(errors).toContain('href="#mcp-idle-days"');
    expect(errors).toContain('value="31"');
    expect(errors).toContain('aria-invalid="true"');
    expect(await db.select().from(mcpOAuthGrants)).toHaveLength(0);
    expect((await submit("99", "1", "deny")).headers.get("Location")).toContain(
      "access_denied",
    );

    const fractional = await submit("7", "1.5");
    const fractionalHtml = await fractional.text();
    expect(fractional.status).toBe(400);
    expect(
      fractionalHtml.match(/<input[^>]+name="maximum_days"[^>]*>/)?.[0],
    ).toContain('value=""');
    expect((await submit("7", "")).status).toBe(400);

    supportsRefresh = false;
    const changed = await submit("7", "30");
    expect(changed.status).toBe(400);
    const changedHtml = await changed.text();
    expect(changedHtml).toContain(
      "Token refresh is unavailable for this client.",
    );
    expect(changedHtml).not.toContain('name="maximum_days"');
    expect(await db.select().from(mcpOAuthGrants)).toHaveLength(0);
    supportsRefresh = true;

    const approval = await submit("7.0", "3e1");
    expect(approval.status).toBe(303);
    const [grant] = await db.select().from(mcpOAuthGrants);
    expect(grant.connectionPolicy).toMatchObject({
      idleDays: 7,
      maximumDays: 30,
    });
    const code = new URL(approval.headers.get("Location")!).searchParams.get(
      "code",
    )!;
    const postToken = (params: Record<string, string>) =>
      issuerApp.request("/oauth/mcp/token", {
        method: "POST",
        body: new URLSearchParams({ client_id: clientId, resource, ...params }),
      });
    const postRevocation = (token: string, revokingClientId = clientId) =>
      issuerApp.request("/oauth/mcp/revoke", {
        method: "POST",
        body: new URLSearchParams({
          client_id: revokingClientId,
          token,
          token_type_hint: "refresh_token",
        }),
      });
    const unsupported = await postToken({ grant_type: "client_credentials" });
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toEqual({
      error: "unsupported_grant_type",
    });
    const missingGrant = await postToken({});
    expect(missingGrant.status).toBe(400);
    expect(await missingGrant.json()).toEqual({ error: "invalid_request" });
    const first = await postToken({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe("no-store");
    const pair = await first.json();
    expect(pair).toMatchObject({
      refresh_token: expect.any(String),
      scope: "mcp:read mcp:followers",
    });
    const malformedId = clientId + "\0";
    const invalidClientRefresh = await postToken({
      grant_type: "refresh_token",
      refresh_token: pair.refresh_token,
      client_id: malformedId,
    });
    expect(invalidClientRefresh.status).toBe(400);
    expect(await invalidClientRefresh.json()).toEqual({
      error: "invalid_request",
    });
    const invalidClientRevocation = await postRevocation(
      pair.refresh_token,
      malformedId,
    );
    expect(invalidClientRevocation.status).toBe(400);
    expect(await invalidClientRevocation.json()).toEqual({
      error: "invalid_request",
    });
    const widerScope = await postToken({
      grant_type: "refresh_token",
      refresh_token: pair.refresh_token,
      scope: "mcp:read mcp:direct",
    });
    expect(widerScope.status).toBe(400);
    expect(await widerScope.json()).toEqual({ error: "invalid_scope" });
    const refreshed = await postToken({
      grant_type: "refresh_token",
      refresh_token: pair.refresh_token,
      scope: "mcp:read",
    });
    expect(refreshed.status).toBe(200);
    const next = await refreshed.json();
    expect(next.scope).toBe("mcp:read");
    expect(next.refresh_token).not.toBe(pair.refresh_token);
    const wrongAudience = await postToken({
      grant_type: "refresh_token",
      refresh_token: next.refresh_token,
      resource: "https://other.test/mcp",
    });
    expect(await wrongAudience.json()).toEqual({ error: "invalid_target" });
    const revoked = await postRevocation(next.refresh_token);
    expect(revoked.status).toBe(200);
    const after = await postToken({
      grant_type: "refresh_token",
      refresh_token: next.refresh_token,
    });
    expect(await after.json()).toEqual({ error: "invalid_grant" });
  });

  it("clamps both form defaults and rejects an approval above the operator cap", async () => {
    const owner = await createAccount();
    const clientId = "https://client.test/metadata.json";
    const issuerApp = createMcpOAuth(
      origin,
      async () => ({
        name: "Refresh client",
        redirectUris: [callback],
        supportsRefresh: true,
      }),
      7,
    );
    const headers = {
      Cookie: await getLoginCookie(),
      "Sec-Fetch-Site": "same-origin",
    };
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: callback,
      resource,
      scope: "mcp:read",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const authorize = `/oauth/mcp/authorize?${query}`;
    const markup = await (
      await issuerApp.request(authorize, { headers })
    ).text();
    for (const name of ["idle_days", "maximum_days"]) {
      const input = markup
        .match(/<input[^>]+>/g)
        ?.find((tag) => tag.includes(`name="${name}"`));
      expect(input).toContain('value="7"');
      expect(input).toContain('max="7"');
    }
    const refused = await issuerApp.request(authorize, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        decision: "allow",
        account: owner.id,
        idle_days: "7",
        maximum_days: "8",
      }),
    });
    expect(refused.status).toBe(400);
    expect(await db.select().from(mcpOAuthGrants)).toHaveLength(0);
  });
});
