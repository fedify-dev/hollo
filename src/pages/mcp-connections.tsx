import { eq, gt, sql } from "drizzle-orm";
import { Hono } from "hono";
import { csrf } from "hono/csrf";

import { DashboardLayout } from "../components/DashboardLayout";
import { SubmitButton } from "../components/forms";
import { db } from "../db";
import { MCP_ENABLED } from "../env";
import { loginRequired } from "../login";
import { disconnectMcpOAuthConnection } from "../mcp-oauth-credentials";
import { accounts, mcpOAuthConnections } from "../schema";
import { uuid } from "../uuid";

export const mcpConnectionsPath = "/settings/mcp/connections";

const page = new Hono();
page.use(csrf(), loginRequired);
page.use(async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  await next();
});

function ConnectionTime({ time }: { time: Date }) {
  return (
    <time datetime={time.toISOString()}>
      {time.toISOString().slice(0, 16).replace("T", " ")} UTC
    </time>
  );
}

page.get("/", async (c) => {
  const connections = await db
    .select({
      id: mcpOAuthConnections.id,
      accountOwnerId: mcpOAuthConnections.accountOwnerId,
      clientId: mcpOAuthConnections.clientId,
      clientName: mcpOAuthConnections.clientName,
      handle: accounts.handle,
      approved: mcpOAuthConnections.approved,
      expires: mcpOAuthConnections.expires,
      absoluteExpires: mcpOAuthConnections.absoluteExpires,
    })
    .from(mcpOAuthConnections)
    .innerJoin(accounts, eq(mcpOAuthConnections.accountOwnerId, accounts.id))
    .where(gt(mcpOAuthConnections.expires, sql`clock_timestamp()`))
    .orderBy(mcpOAuthConnections.approved, mcpOAuthConnections.id);

  return c.html(
    <DashboardLayout title="Hollo: MCP connections" selectedMenu="mcp">
      <div class="space-y-4">
        <h1 class="text-2xl font-semibold">MCP connections</h1>
        {!MCP_ENABLED && (
          <p>MCP is off. You can still disconnect an authorized client here.</p>
        )}
        {c.req.query("disconnected") === "1" && (
          <p role="status">The connection is disconnected.</p>
        )}
        {c.req.query("disconnected") === "0" && (
          <p role="status">
            That connection is no longer available for this account.
          </p>
        )}
        {connections.length === 0 ? (
          <p class="text-neutral-600 dark:text-neutral-400">
            No active OAuth connections.
          </p>
        ) : (
          <ul class="divide-y divide-neutral-200 dark:divide-neutral-800">
            {connections.map((connection) => {
              const reference = connection.id.slice(-12);
              return (
                <li class="space-y-3 py-4">
                  <h2 class="break-words text-lg font-semibold">
                    {connection.clientName}
                  </h2>
                  <p class="break-all text-sm text-neutral-600 dark:text-neutral-400">
                    Client ID <code>{connection.clientId}</code>
                    <br />
                    {connection.handle} · {reference}
                  </p>
                  <dl class="grid gap-3 text-sm sm:grid-cols-3">
                    <div>
                      <dt class="font-medium">Approved</dt>
                      <dd>
                        <ConnectionTime time={connection.approved} />
                      </dd>
                    </div>
                    <div>
                      <dt class="font-medium">Expires</dt>
                      <dd>
                        <ConnectionTime time={connection.expires} />
                      </dd>
                    </div>
                    <div>
                      <dt class="font-medium">Latest expiry</dt>
                      <dd>
                        <ConnectionTime time={connection.absoluteExpires} />
                      </dd>
                    </div>
                  </dl>
                  <form
                    method="post"
                    action={`${mcpConnectionsPath}/${connection.id}/disconnect`}
                  >
                    <input
                      type="hidden"
                      name="account"
                      value={connection.accountOwnerId}
                    />
                    <SubmitButton variant="danger">
                      Disconnect
                      <span class="sr-only">
                        {" "}
                        {connection.clientName} ({reference})
                      </span>
                    </SubmitButton>
                  </form>
                </li>
              );
            })}
          </ul>
        )}
        {MCP_ENABLED && (
          <a class="underline" href="/settings/mcp">
            Back to MCP settings
          </a>
        )}
      </div>
    </DashboardLayout>,
  );
});

page.post("/:id/disconnect", async (c) => {
  const id = uuid.safeParse(c.req.param("id"));
  const form = await c.req.parseBody({ all: true });
  const owner = uuid.safeParse(form.account);
  if (!id.success || !owner.success) return c.notFound();
  const disconnected = await disconnectMcpOAuthConnection(owner.data, id.data);
  return c.redirect(
    `${mcpConnectionsPath}?disconnected=${disconnected ? "1" : "0"}`,
    303,
  );
});

export default page;
