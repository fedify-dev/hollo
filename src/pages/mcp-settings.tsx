import { Hono, type Context } from "hono";
import { csrf } from "hono/csrf";
import { z } from "zod";

import { DashboardLayout } from "../components/DashboardLayout";
import {
  CheckboxField,
  SelectField,
  SubmitButton,
  TextField,
} from "../components/forms";
import { db } from "../db";
import { WEB_ORIGIN } from "../env";
import { loginRequired } from "../login";
import { mcpClientName, mcpRedirectUri } from "../mcp-client-metadata";
import {
  issueManualMcpToken,
  listManualMcpTokens,
  manualMcpTokenFields,
  revokeManualMcpToken,
} from "../mcp-credentials";
import { mcpResourcePath } from "../mcp-paths";
import {
  isMcpProtectedScope,
  mcpScopeDependencyError,
  mcpSupportedScopes,
  mcpProtectedScopeWarning,
  mcpScopeLabels,
} from "../mcp-permissions";
import { mcpOAuthClients } from "../schema";
import { isUuid, uuid, uuidv7 } from "../uuid";
import { mcpConnectionsPath } from "./mcp-connections";

const path = "/settings/mcp";
const formClass =
  "rounded-md border border-neutral-300 p-4 dark:border-neutral-700 space-y-3";

const settings = new Hono();
settings.use(csrf());
settings.use(loginRequired);
settings.use(async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  await next();
});

const formSchema = manualMcpTokenFields.extend({
  account: uuid,
  lifetimeDays: z.coerce.number().int().min(1).max(365),
});
const clientFormSchema = z.object({
  name: mcpClientName,
  redirectUri: z.string().trim().pipe(mcpRedirectUri),
});

async function renderSettings(c: Context, retry?: z.output<typeof formSchema>) {
  const owners = await db.query.accountOwners.findMany({
    orderBy: { handle: "asc" },
  });
  const items = await Promise.all(
    owners.map(async (owner) => ({
      owner,
      tokens: await listManualMcpTokens(owner.id),
    })),
  );
  const endpoint = new URL(mcpResourcePath, WEB_ORIGIN ?? c.req.url).href;
  const clients = await db
    .select()
    .from(mcpOAuthClients)
    .orderBy(mcpOAuthClients.name, mcpOAuthClients.id);

  return c.html(
    <DashboardLayout title="Hollo: MCP" selectedMenu="mcp">
      <div class="space-y-6">
        <h1 class="text-2xl font-semibold">MCP</h1>
        <a class="underline" href={mcpConnectionsPath}>
          Manage OAuth connections
        </a>
        <div class="space-y-2">
          <TextField
            id="mcp-url"
            name="endpoint"
            label="Connection URL"
            readonly
            value={endpoint}
          />
          <p>
            Authorized clients receive the data they request. Bookmarks and
            timelines can reveal private choices even when the posts are public.
            Hollo does not call an AI model itself.
          </p>
          <p>
            Turning MCP off blocks connections without revoking tokens. An
            unexpired token works again when MCP is turned back on unless you
            revoke it.
          </p>
        </div>
        {owners.length === 0 ? (
          <p>Create a local account before issuing a token.</p>
        ) : (
          <form class={formClass} method="post" action={`${path}/tokens`}>
            <h2 class="text-lg font-semibold">Issue a manual token</h2>
            <SelectField
              id="mcp-account"
              name="account"
              label="Account (required)"
              required
            >
              {owners.map((owner) => (
                <option value={owner.id} selected={owner.id === retry?.account}>
                  {owner.handle}
                </option>
              ))}
            </SelectField>
            <TextField
              id="mcp-name"
              name="name"
              label="Name"
              labelExtra="required"
              maxlength={128}
              value={retry?.name}
              required
            />
            <TextField
              id="mcp-lifetime"
              name="lifetimeDays"
              label="Expires after (days)"
              labelExtra="required"
              type="number"
              min={1}
              max={365}
              value={retry?.lifetimeDays ?? 30}
              required
            />
            <fieldset class="space-y-2">
              <legend>Permissions (select at least one)</legend>
              {mcpSupportedScopes
                .filter((scope) => !isMcpProtectedScope(scope))
                .map((scope) => (
                  <CheckboxField
                    id={`scope-${scope}`}
                    name="scopes"
                    value={scope}
                    label={mcpScopeLabels[scope]}
                    checked={retry?.scopes.includes(scope)}
                  />
                ))}
            </fieldset>
            <fieldset class="space-y-2">
              <legend>Optional non-public access</legend>
              <p>{mcpProtectedScopeWarning}</p>
              <p>
                Select at least one search, bookmarks, or timelines permission.
                Direct Messages also requires the search and lookup permission.
              </p>
              {mcpSupportedScopes.includes("mcp:direct-thread") && (
                <p
                  id="mcp-direct-thread-help"
                  role={retry ? "alert" : undefined}
                  class={
                    retry ? "text-xs text-red-600 dark:text-red-400" : undefined
                  }
                >
                  To read direct message threads, also select the search and
                  lookup permission and the direct message permission.
                </p>
              )}
              {mcpSupportedScopes.filter(isMcpProtectedScope).map((scope) => (
                <CheckboxField
                  id={`scope-${scope}`}
                  name="scopes"
                  value={scope}
                  label={mcpScopeLabels[scope]}
                  checked={retry?.scopes.includes(scope)}
                  aria-describedby={
                    scope === "mcp:direct-thread"
                      ? "mcp-direct-thread-help"
                      : undefined
                  }
                />
              ))}
            </fieldset>
            <SubmitButton>Issue token</SubmitButton>
          </form>
        )}
        <form class={formClass} method="post" action={`${path}/clients`}>
          <h2 class="text-lg font-semibold">Register a public OAuth client</h2>
          <TextField
            id="mcp-client-name"
            name="name"
            label="Client name"
            required
            maxlength={128}
          />
          <TextField
            id="mcp-client-redirect"
            name="redirectUri"
            label="Callback URL"
            required
            type="url"
            maxlength={2048}
          />
          <SubmitButton>Register client</SubmitButton>
        </form>
        {clients.length > 0 && (
          <section class="space-y-3" aria-labelledby="mcp-clients-heading">
            <h2 id="mcp-clients-heading" class="text-lg font-semibold">
              Registered OAuth clients
            </h2>
            <ul class="space-y-3">
              {clients.map((client) => (
                <li class={formClass}>
                  <strong>{client.name}</strong>
                  <div>
                    Client ID: <code>{client.id}</code>
                  </div>
                  <div class="break-all">
                    Callback: {client.redirectUris[0]}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section class="space-y-3" aria-labelledby="mcp-tokens-heading">
          <h2 class="text-lg font-semibold" id="mcp-tokens-heading">
            Manual tokens
          </h2>
          {items.every(({ tokens }) => tokens.length === 0) && (
            <p>No tokens have been issued.</p>
          )}
          {items.flatMap(({ owner, tokens }) =>
            tokens.map((token) => (
              <article class={formClass}>
                <h3 class="font-semibold">{token.name}</h3>
                <p>{owner.handle}</p>
                <p>
                  {token.scopes
                    .map((scope) => mcpScopeLabels[scope])
                    .join("; ")}
                </p>
                <p>
                  {token.revoked != null
                    ? "Revoked"
                    : token.expires.getTime() <= Date.now()
                      ? "Expired"
                      : "Expires"}{" "}
                  <time
                    datetime={(token.revoked ?? token.expires).toISOString()}
                  >
                    {(token.revoked ?? token.expires).toISOString()}
                  </time>
                </p>
                {token.revoked == null && (
                  <form
                    method="post"
                    action={`${path}/tokens/${token.id}/revoke`}
                  >
                    <input type="hidden" name="account" value={owner.id} />
                    <SubmitButton variant="danger">
                      Revoke <span class="sr-only">{token.name}</span>
                    </SubmitButton>
                  </form>
                )}
              </article>
            )),
          )}
        </section>
      </div>
    </DashboardLayout>,
    retry == null ? 200 : 400,
  );
}

settings.get("/", (c) => renderSettings(c));

settings.post("/clients", async (c) => {
  const result = clientFormSchema.safeParse(
    await c.req.parseBody({ all: true }),
  );
  if (!result.success) {
    return c.html(
      <DashboardLayout title="Hollo: MCP" selectedMenu="mcp">
        <h1 class="text-2xl font-semibold">Client not registered</h1>
        <p role="alert">
          Enter a name and a valid HTTPS or loopback callback URL.
        </p>
        <a href={path}>Back to MCP settings</a>
      </DashboardLayout>,
      400,
    );
  }
  await db.insert(mcpOAuthClients).values({
    id: uuidv7(),
    name: result.data.name,
    redirectUris: [result.data.redirectUri],
  });
  return c.redirect(path, 303);
});

settings.post("/tokens", async (c) => {
  const data = await c.req.parseBody({ all: true });
  const checked = formSchema.safeParse({
    ...data,
    scopes: [data.scopes ?? []].flat(),
  });
  const owner = checked.success
    ? await db.query.accountOwners.findFirst({
        where: { id: { eq: checked.data.account } },
      })
    : null;
  const error = checked.success
    ? mcpScopeDependencyError(checked.data.scopes)
    : undefined;
  if (
    checked.success &&
    owner != null &&
    error?.kind === "direct_thread_prerequisite"
  ) {
    return renderSettings(c, {
      ...checked.data,
      account: owner.id,
    });
  }
  if (!checked.success || owner == null || error != null) {
    return c.html(
      <DashboardLayout title="Hollo: MCP" selectedMenu="mcp">
        <h1 class="text-2xl font-semibold">Token not issued</h1>
        <p role="alert">
          Choose an account, enter a name, set a lifetime of 1–365 days, and
          select at least one search, bookmarks, or timelines permission. Direct
          Messages requires the search and lookup permission.
        </p>
        <a href={path}>Back to MCP settings</a>
      </DashboardLayout>,
      400,
    );
  }
  const { secret } = await issueManualMcpToken(owner.id, checked.data);
  return c.html(
    <DashboardLayout title="Hollo: MCP token" selectedMenu="mcp">
      <div class="space-y-3">
        <h1 class="text-2xl font-semibold">MCP token issued</h1>
        <p id="mcp-secret-help">
          Copy this token now. Hollo cannot show it again. Send it as a bearer
          token in your client's Authorization header.
        </p>
        <TextField
          id="mcp-secret"
          name="token"
          label="Bearer token"
          aria-describedby="mcp-secret-help"
          readonly
          value={secret}
        />
        <a href={path}>Back to MCP settings</a>
      </div>
    </DashboardLayout>,
  );
});

settings.post("/tokens/:id/revoke", async (c) => {
  const id = c.req.param("id");
  const owner = uuid.safeParse((await c.req.parseBody()).account);
  if (!isUuid(id) || !owner.success) return c.notFound();
  await revokeManualMcpToken(owner.data, id);
  return c.redirect(path, 303);
});

export default settings;
