import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { z } from "zod";

import { DashboardLayout } from "./components/DashboardLayout";
import { CheckboxField, SubmitButton, TextField } from "./components/forms";
import { db } from "./db";
import { MCP_OAUTH_MAX_CONNECTION_TTL_DAYS } from "./env";
import { loginRequired } from "./login";
import { loadMcpClientMetadata, mcpRedirectUri } from "./mcp-client-metadata";
import {
  exchangeMcpOAuthGrant,
  issueMcpOAuthGrant,
  refreshMcpOAuthToken,
  revokeMcpOAuthToken,
} from "./mcp-oauth-credentials";
import {
  mcpIssuerMetadataPath,
  mcpIssuerPath,
  mcpResourcePath,
} from "./mcp-paths";
import {
  isMcpProtectedScope,
  mcpProtectedScopeWarning,
  mcpScopeDependencyError,
  mcpScopeLabels,
  mcpSupportedScopes,
} from "./mcp-permissions";
import { mcpOAuthClients, type McpScope } from "./schema";
import { isUuid, uuid, type Uuid } from "./uuid";

const scopeSchema = z
  .string()
  .max(100)
  .transform((value) => [...new Set(value.split(" "))])
  .pipe(z.array(z.enum(mcpSupportedScopes)).min(1));

const clientIdSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((clientId) => !clientId.includes("\0"));

const authorizationTargetSchema = z.object({
  client_id: clientIdSchema,
  redirect_uri: mcpRedirectUri.optional(),
  state: z.string().max(1024).optional(),
});

const authorizationSchema = z.object({
  response_type: z.literal("code"),
  resource: z.url().max(2048),
  scope: scopeSchema,
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal("S256"),
});

const tokenSchema = z.object({
  grant_type: z.literal("authorization_code"),
  client_id: clientIdSchema,
  redirect_uri: mcpRedirectUri.optional(),
  resource: z.url().max(2048),
  code: z.string().max(128),
  code_verifier: z.string().max(128),
});

const refreshSchema = z.object({
  grant_type: z.literal("refresh_token"),
  client_id: clientIdSchema,
  resource: z.url().max(2048),
  refresh_token: z.string().max(128),
  scope: z.string().max(100).optional(),
});

const durationSchema = z
  .string()
  .regex(/^-?(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/)
  .transform(Number)
  .pipe(z.int());

function consentDurations(
  form: { idle_days?: unknown; maximum_days?: unknown },
  maxConnectionDays: number,
) {
  const durationRangeError =
    maxConnectionDays === 1
      ? "Enter 1 day."
      : `Enter a whole number from 1 to ${maxConnectionDays}.`;
  const idle = durationSchema.safeParse(form.idle_days);
  const maximum = durationSchema.safeParse(form.maximum_days);
  const maximumError =
    !maximum.success || maximum.data < 1 || maximum.data > maxConnectionDays
      ? durationRangeError
      : undefined;
  const idleError =
    !idle.success || idle.data < 1 || idle.data > maxConnectionDays
      ? durationRangeError
      : maximumError == null && maximum.success && idle.data > maximum.data
        ? "Enter a period no longer than the maximum connection lifetime."
        : undefined;
  return {
    idleDays: idle.success ? idle.data : undefined,
    maximumDays: maximum.success ? maximum.data : undefined,
    idleError,
    maximumError,
  };
}

const revocationSchema = z.object({
  client_id: clientIdSchema,
  token: z.string().max(128),
});

const parameterize = (url: URL) =>
  Object.fromEntries(
    Array.from(url.searchParams.keys(), (key) => [
      key,
      url.searchParams.getAll(key).length === 1
        ? url.searchParams.get(key)
        : url.searchParams.getAll(key),
    ]),
  );

// RFC 8252 §7.3 allows native clients to choose a loopback IP port at
// authorization time. Apply the same rule to the literal localhost hostname
// for clients such as Claude Code. Compare the rest of the URI verbatim.
const loopbackAuthority =
  /^(http:\/\/(?:127\.0\.0\.1|\[::1\]|localhost))(?::[0-9]+)?(?=[/?]|$)/i;

function matchesRegisteredRedirect(requested: string, registered: string) {
  return (
    requested === registered ||
    (loopbackAuthority.test(requested) &&
      requested.replace(loopbackAuthority, "$1") ===
        registered.replace(loopbackAuthority, "$1"))
  );
}

export function createMcpOAuth(
  webOrigin?: string,
  loadMetadata = loadMcpClientMetadata,
  maxConnectionDays = MCP_OAUTH_MAX_CONNECTION_TTL_DAYS,
) {
  const defaultMaximumDays = Math.min(90, maxConnectionDays);
  const defaultIdleDays = Math.min(30, defaultMaximumDays);
  const app = new Hono();
  const origin = (url: string) => webOrigin ?? new URL(url).origin;
  const resource = (url: string) => new URL(mcpResourcePath, origin(url));

  const loadClient = async (clientId: string, signal: AbortSignal) => {
    if (!isUuid(clientId)) return await loadMetadata(clientId, signal);
    const [client] = await db
      .select()
      .from(mcpOAuthClients)
      .where(eq(mcpOAuthClients.id, clientId))
      .limit(1);
    return client == null ? null : { ...client, supportsRefresh: true };
  };

  const checkAuthorization = async (url: URL, signal: AbortSignal) => {
    const params = parameterize(url);
    const target = authorizationTargetSchema.safeParse(params);
    if (!target.success) return null;
    const client = await loadClient(target.data.client_id, signal);
    if (client == null) return null;
    const redirect = mcpRedirectUri.safeParse(
      target.data.redirect_uri ??
        (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined),
    );
    if (
      !redirect.success ||
      !client.redirectUris.some((registered) =>
        matchesRegisteredRedirect(redirect.data, registered),
      )
    ) {
      return null;
    }
    const data = { ...target.data, redirect_uri: redirect.data };
    if (params.resource !== resource(url.href).href) {
      return { data, error: { error: "invalid_target" } } as const;
    }
    const scopes = scopeSchema.safeParse(params.scope);
    const description = scopes.success
      ? mcpScopeDependencyError(scopes.data)?.message
      : "Request at least one supported MCP tool permission.";
    if (description != null) {
      return {
        data,
        error: { error: "invalid_scope", error_description: description },
      } as const;
    }
    const result = authorizationSchema.safeParse(params);
    if (!result.success)
      return { data, error: { error: "invalid_request" } } as const;
    return { data: { ...data, ...result.data }, client };
  };

  function callbackUrl(
    requestUrl: string,
    data: { redirect_uri: string; state?: string },
    response: { code: string } | { error: string; error_description?: string },
  ) {
    const redirect = new URL(data.redirect_uri);
    const params = new URLSearchParams({
      iss: new URL(mcpIssuerPath, origin(requestUrl)).href,
    });
    if ("code" in response) {
      params.set("code", response.code);
    } else {
      params.set("error", response.error);
      if (response.error_description != null) {
        params.set("error_description", response.error_description);
      }
    }
    if (data.state != null) params.set("state", data.state);
    redirect.search = redirect.search
      ? `${redirect.search}&${params}`
      : `?${params}`;
    return redirect.href;
  }

  app.get(mcpIssuerMetadataPath, (c) => {
    const issuer = new URL(mcpIssuerPath, origin(c.req.url));
    return c.json({
      issuer: issuer.href,
      authorization_endpoint: `${issuer.href}/authorize`,
      token_endpoint: `${issuer.href}/token`,
      revocation_endpoint: `${issuer.href}/revoke`,
      scopes_supported: mcpSupportedScopes,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  const authorizePath = `${mcpIssuerPath}/authorize`;
  app.use(authorizePath, async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Content-Security-Policy", "frame-ancestors 'none'");
    c.header("X-Frame-Options", "DENY");
    await next();
  });

  type VerifiedAuthorization = Extract<
    NonNullable<Awaited<ReturnType<typeof checkAuthorization>>>,
    { client: unknown }
  >;

  async function renderConsent(
    authorization: VerifiedAuthorization,
    request: URL,
    selection?: {
      owner: Uuid;
      scopes: readonly McpScope[];
      durations?: ReturnType<typeof consentDurations>;
      scopeError?: ReturnType<typeof mcpScopeDependencyError>;
      refreshUnavailable?: boolean;
    },
  ) {
    const { data, client } = authorization;
    const protectedScopes = data.scope.filter(isMcpProtectedScope);
    const durations = selection?.durations;
    const idleError = durations?.idleError;
    const maximumError = durations?.maximumError;
    const threadScopeError =
      selection?.scopeError?.kind === "direct_thread_prerequisite";
    const owners = await db.query.accountOwners.findMany({
      orderBy: { handle: "asc" },
      with: { account: { columns: { name: true, handle: true } } },
    });
    return (
      <DashboardLayout title="Hollo: Authorize MCP" selectedMenu="mcp">
        <div class="space-y-4">
          <h1 class="text-2xl font-semibold">Authorize {client.name}</h1>
          {!isUuid(data.client_id) && (
            <p class="break-all">
              Published client ID: <code>{data.client_id}</code>
            </p>
          )}
          <p>
            After your decision, your browser returns to{" "}
            {new URL(data.redirect_uri).host}.
          </p>
          <p>The client requests these permissions:</p>
          <ul class="list-disc ps-6">
            {data.scope
              .filter((scope) => !isMcpProtectedScope(scope))
              .map((scope) => (
                <li>{mcpScopeLabels[scope]}</li>
              ))}
          </ul>
          <form
            method="post"
            action={`${mcpIssuerPath}/authorize${request.search}`}
            class="space-y-3"
            novalidate={client.supportsRefresh}
          >
            {selection?.refreshUnavailable && (
              <p role="alert" tabIndex={-1} autofocus>
                Token refresh is unavailable for this client. Review this
                connection before allowing access.
              </p>
            )}
            {(idleError != null || maximumError != null) && (
              <div role="alert" class="space-y-2">
                <h2 class="font-semibold" tabIndex={-1} autofocus>
                  Check the connection lifetime
                </h2>
                <ul class="list-disc ps-6">
                  {idleError && (
                    <li>
                      <a class="underline" href="#mcp-idle-days">
                        Days without a token refresh
                      </a>
                    </li>
                  )}
                  {maximumError && (
                    <li>
                      <a class="underline" href="#mcp-maximum-days">
                        Maximum connection lifetime
                      </a>
                    </li>
                  )}
                </ul>
              </div>
            )}
            {owners.length > 0 ? (
              <fieldset class="space-y-2">
                <legend class="text-sm font-medium text-neutral-800 dark:text-neutral-200">
                  Choose an account to authorize
                </legend>
                {owners.map(({ id, account }, index) => (
                  <label
                    for={`mcp-owner-${id}`}
                    class="flex cursor-pointer items-start gap-3 rounded-md border border-neutral-200 bg-white p-3 transition-colors hover:border-brand-400 has-[:checked]:border-brand-500 has-[:checked]:bg-brand-50 dark:border-neutral-800 dark:bg-neutral-950 dark:hover:border-brand-600 dark:has-[:checked]:bg-brand-950/40 motion-reduce:transition-none"
                  >
                    <input
                      id={`mcp-owner-${id}`}
                      type="radio"
                      name="account"
                      value={id}
                      checked={
                        selection == null ? index === 0 : selection.owner === id
                      }
                      required
                      class="mt-1 size-4 shrink-0 accent-brand-600 focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2 dark:accent-brand-500 dark:focus-visible:ring-offset-neutral-950"
                    />
                    <span class="min-w-0 flex-1">
                      <span class="block break-words font-semibold text-neutral-900 dark:text-neutral-100">
                        {account.name || account.handle}
                      </span>
                      {account.name && (
                        <span class="mt-0.5 block break-all text-xs text-neutral-600 dark:text-neutral-400">
                          {account.handle}
                        </span>
                      )}
                    </span>
                  </label>
                ))}
              </fieldset>
            ) : (
              <p>Create a local account before authorizing a client.</p>
            )}
            {protectedScopes.length > 0 && (
              <fieldset class="space-y-2">
                <legend class="font-medium">Optional non-public access</legend>
                <p>{mcpProtectedScopeWarning}</p>
                {protectedScopes.includes("mcp:direct-thread") && (
                  <p
                    id="consent-direct-thread-help"
                    role={threadScopeError ? "alert" : undefined}
                    class={
                      threadScopeError
                        ? "text-xs text-red-600 dark:text-red-400"
                        : undefined
                    }
                  >
                    To read direct message threads, also select the direct
                    message permission.
                  </p>
                )}
                {protectedScopes.map((scope) => (
                  <CheckboxField
                    id={`consent-${scope}`}
                    name="protected_scopes"
                    value={scope}
                    label={mcpScopeLabels[scope]}
                    checked={selection?.scopes.includes(scope)}
                    aria-describedby={
                      scope === "mcp:direct-thread"
                        ? "consent-direct-thread-help"
                        : undefined
                    }
                  />
                ))}
              </fieldset>
            )}
            {client.supportsRefresh ? (
              <fieldset class="space-y-3">
                <legend class="text-sm font-medium">Connection lifetime</legend>
                <p class="text-sm">
                  A successful token refresh, including one in the background,
                  extends the connection up to the maximum lifetime. This server
                  allows up to {maxConnectionDays}{" "}
                  {maxConnectionDays === 1 ? "day" : "days"} from approval.
                </p>
                <div class="grid gap-3 sm:grid-cols-2">
                  <TextField
                    type="number"
                    id="mcp-idle-days"
                    name="idle_days"
                    label="Days without a token refresh"
                    min={1}
                    max={maxConnectionDays}
                    step={1}
                    required
                    value={
                      durations ? (durations.idleDays ?? "") : defaultIdleDays
                    }
                    error={idleError}
                  />
                  <TextField
                    type="number"
                    id="mcp-maximum-days"
                    name="maximum_days"
                    label="Maximum connection lifetime (days)"
                    min={1}
                    max={maxConnectionDays}
                    step={1}
                    required
                    value={
                      durations
                        ? (durations.maximumDays ?? "")
                        : defaultMaximumDays
                    }
                    error={maximumError}
                  />
                </div>
              </fieldset>
            ) : (
              <p class="text-sm">
                This client must reconnect when its access token expires.
              </p>
            )}
            <div class="flex flex-wrap gap-3">
              <SubmitButton
                name="decision"
                value="allow"
                disabled={owners.length === 0}
              >
                Allow
              </SubmitButton>
              <SubmitButton name="decision" value="deny" variant="secondary">
                Deny
              </SubmitButton>
            </div>
          </form>
        </div>
      </DashboardLayout>
    );
  }

  app.get(authorizePath, loginRequired, async (c) => {
    const request = new URL(c.req.url);
    const authorization = await checkAuthorization(request, c.req.raw.signal);
    if (authorization == null) return c.json({ error: "invalid_request" }, 400);
    if (authorization.error != null) {
      return c.redirect(
        callbackUrl(c.req.url, authorization.data, authorization.error),
        303,
      );
    }
    return c.html(await renderConsent(authorization, request));
  });

  app.post(authorizePath, csrf(), loginRequired, async (c) => {
    const authorization = await checkAuthorization(
      new URL(c.req.url),
      c.req.raw.signal,
    );
    if (authorization == null) return c.json({ error: "invalid_request" }, 400);
    if (authorization.error != null) {
      return c.redirect(
        callbackUrl(c.req.url, authorization.data, authorization.error),
        303,
      );
    }
    const form = await c.req.parseBody({ all: true });
    const { data } = authorization;
    if (form.decision === "deny") {
      return c.redirect(
        callbackUrl(c.req.url, data, { error: "access_denied" }),
        303,
      );
    } else if (form.decision === "allow") {
      const ownerId = uuid.safeParse(form.account);
      if (!ownerId.success) return c.json({ error: "invalid_request" }, 400);
      const owner = await db.query.accountOwners.findFirst({
        where: { id: { eq: ownerId.data } },
      });
      if (owner == null) return c.json({ error: "invalid_request" }, 400);
      const selected = [form.protected_scopes].flat();
      const scopes = data.scope.filter(
        (scope) => !isMcpProtectedScope(scope) || selected.includes(scope),
      );
      const error = mcpScopeDependencyError(scopes);
      const supportsRefresh = authorization.client.supportsRefresh;
      const durations = supportsRefresh
        ? consentDurations(form, maxConnectionDays)
        : undefined;
      const refreshUnavailable =
        !supportsRefresh &&
        (form.idle_days != null || form.maximum_days != null);
      if (
        refreshUnavailable ||
        error != null ||
        durations?.idleError != null ||
        durations?.maximumError != null
      ) {
        return c.html(
          await renderConsent(authorization, new URL(c.req.url), {
            owner: owner.id,
            scopes,
            durations,
            scopeError: error,
            refreshUnavailable,
          }),
          400,
        );
      }
      const code = await issueMcpOAuthGrant({
        accountOwnerId: owner.id,
        clientId: data.client_id,
        redirectUri: data.redirect_uri,
        resource: data.resource,
        challenge: data.code_challenge,
        scopes,
        connectionPolicy:
          durations?.idleDays == null || durations.maximumDays == null
            ? undefined
            : {
                clientName: authorization.client.name,
                idleDays: durations.idleDays,
                maximumDays: durations.maximumDays,
              },
      });
      return c.redirect(callbackUrl(c.req.url, data, { code }), 303);
    } else {
      return c.json({ error: "invalid_request" }, 400);
    }
  });

  app.post(`${mcpIssuerPath}/token`, async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    const form = await c.req.parseBody({ all: true });
    if (c.req.header("Authorization") != null || form.client_secret != null) {
      return c.json({ error: "invalid_client" }, 400);
    }
    let token;
    if (form.grant_type === "authorization_code") {
      const result = tokenSchema.safeParse(form);
      if (
        !result.success ||
        result.data.resource !== resource(c.req.url).href
      ) {
        return c.json({ error: "invalid_request" }, 400);
      }
      const data = result.data;
      token = await exchangeMcpOAuthGrant({
        code: data.code,
        verifier: data.code_verifier,
        clientId: data.client_id,
        redirectUri: data.redirect_uri,
        resource: data.resource,
      });
    } else if (form.grant_type === "refresh_token") {
      const result = refreshSchema.safeParse(form);
      if (!result.success) return c.json({ error: "invalid_request" }, 400);
      const data = result.data;
      if (data.resource !== resource(c.req.url).href) {
        return c.json({ error: "invalid_target" }, 400);
      }
      token = await refreshMcpOAuthToken({
        refreshToken: data.refresh_token,
        clientId: data.client_id,
        resource: data.resource,
        requestedScopes: data.scope ? data.scope.split(" ") : undefined,
      });
      if (token === "invalid_scope") return c.json({ error: token }, 400);
    } else if (typeof form.grant_type === "string" && form.grant_type !== "") {
      return c.json({ error: "unsupported_grant_type" }, 400);
    } else {
      return c.json({ error: "invalid_request" }, 400);
    }
    if (token === "temporarily_unavailable")
      return c.json({ error: token }, 503);
    if (token == null) return c.json({ error: "invalid_grant" }, 400);
    return c.json({
      access_token: token.accessToken,
      token_type: "Bearer",
      expires_in: token.expiresIn,
      scope: token.scopes.join(" "),
      refresh_token: token.refreshToken,
    });
  });

  app.post(`${mcpIssuerPath}/revoke`, async (c) => {
    c.header("Cache-Control", "no-store");
    const form = await c.req.parseBody({ all: true });
    if (c.req.header("Authorization") != null || form.client_secret != null) {
      return c.json({ error: "invalid_client" }, 400);
    }
    const result = revocationSchema.safeParse(form);
    if (!result.success) return c.json({ error: "invalid_request" }, 400);
    const { token, client_id } = result.data;
    await revokeMcpOAuthToken(token, client_id, resource(c.req.url));
    return c.body(null, 200);
  });

  return app;
}
