---
title: Connect an MCP client
description: Enable Hollo's read-only MCP endpoint and connect with OAuth or a manual token.
---

The [Model Context Protocol (MCP)] lets a client search public and unlisted
posts, look up accounts and threads, and read bookmarks and timelines.
An MCP client cannot publish, follow, like, or change your bookmarks.

Set `MCP=true` in your [environment] and restart Hollo. In your client, use
Streamable HTTP and the `/mcp` URL on your instance's web origin, for example
`https://hollo.example.com/mcp`. Hollo supports protocol versions `2026-07-28`
and `2025-11-25` on that URL. There is no separate legacy HTTP+SSE endpoint.
Hollo rejects `/mcp` requests whose `Origin` header names a different origin.

[Model Context Protocol (MCP)]: https://modelcontextprotocol.io/
[environment]: /install/env/#mcp


Authorize your client
---------------------

### OAuth

Hollo accepts public OAuth clients, which do not use a client secret. If your
client supplies a [Client ID Metadata Document] over public HTTPS, it must
declare `client_id` (exactly the document URL), `client_name`, and
`redirect_uris`. If you declare an authentication method, it must support
`none`. Use a document path on a public HTTPS
hostname at the default port. Hollo accepts up to 32 KiB of uncompressed
`application/json` and does not follow redirects. If you include `grant_types`
or `response_types`, they must list `authorization_code` or `code`,
respectively. Add the `/mcp` URL to the client and follow its sign-in prompt.

If the client accepts a preregistered client ID instead, open **MCP** in the
dashboard, fill in **Client name** and one exact **Callback URL**, and copy
the assigned client ID into the client's configuration. For both methods, the
redirect URL must exactly match a URL registered in the metadata document or
the dashboard, except that an HTTP callback to `127.0.0.1`, `[::1]`, or
`localhost` may use a different port. A client with a single registered
callback can omit the URL when requesting authorization. OAuth 2.1 clients
can omit it when exchanging the code; if sent, it must match the authorized
URL exactly, including the port. Registered redirect URLs must use HTTPS or
HTTP with a loopback address, and must not use reserved OAuth response query
parameters such as `code`, `state`, or `iss`.

The MCP OAuth issuer is `/oauth/mcp`, separate from Hollo's Mastodon-compatible
OAuth issuer. It supports the authorization code flow with `S256` PKCE.
Clients must request one or more supported scopes and no unknown scopes.
They must supply the exact `/mcp`
URL as `resource` in authorization, code exchange, and refresh requests.
Hollo does not support Dynamic Client Registration.

Hollo issues refresh tokens to preregistered clients and to clients whose
metadata lists both `authorization_code` and `refresh_token`. A successful
refresh returns a new refresh token. Store the replacement and use it for
the next refresh. Reusing a consumed refresh token disconnects that OAuth
connection, including after a duplicate request or a lost refresh response.
When disconnecting through the revocation endpoint, send the token and
client ID. The endpoint uses Hollo's configured MCP resource. It returns
the same success response for unknown tokens and tokens that belong to
another public client.

Access tokens last one hour by default. The operator can set
`MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS`. When authorizing a refreshable
connection, choose how long it can go without a successful refresh and
how long it can last from approval. The defaults are 30 and 90 days,
subject to `MCP_OAUTH_MAX_CONNECTION_TTL_DAYS`. A successful refresh,
including a refresh in the background, starts a new waiting period
within the maximum. Existing access-token-only connections need to
authorize again to receive refresh tokens.

Open **MCP** in the dashboard and follow **Manage OAuth connections** to
disconnect a refreshable connection and invalidate its access and refresh
tokens. You can also visit `/settings/mcp/connections` directly while MCP
is off. Access-only tokens remain valid until they expire or the client
revokes them through the OAuth issuer. The OAuth endpoints are unavailable
while MCP is off.

[Client ID Metadata Document]: https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/

### Manual token

In the dashboard, open **MCP**, name the token, choose an account, grant only
the permissions the client needs, and set an expiry of 1–365 days. Copy the
token when it is first displayed.
Configure the client to send it as `Authorization: Bearer <token>` and keep it
in your client's secret store, not in a shared configuration file.

For example, VS Code can prompt for the token when the following entry is
started from `mcp.json`:

~~~~ json
{
  "inputs": [
    { "type": "promptString", "id": "hollo-token", "description": "Hollo MCP token", "password": true }
  ],
  "servers": {
    "hollo": {
      "type": "http",
      "url": "https://hollo.example.com/mcp",
      "headers": { "Authorization": "Bearer ${input:hollo-token}" }
    }
  }
}
~~~~

Revoke manual tokens you no longer trust before disabling MCP. If `MCP` is
not `true`, Hollo hides the endpoint and its dashboard page and accepts
neither kind of token. If you enable MCP again, tokens that have not expired
or been revoked work again.
Disabling MCP does not remove accounts or posts already saved by the tools.


Choose permissions
------------------

| Dashboard permission                                                    | OAuth scope         | Tools                                                                       |
| ----------------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------- |
| Search and look up public and unlisted posts and accounts               | `mcp:read`          | `search`, `get_account`, `get_post`, `get_thread`, `list_account_posts`     |
| Read bookmarks                                                          | `mcp:bookmarks`     | `list_bookmarks` for the approved account                                   |
| Read home and list timelines                                            | `mcp:timelines`     | `get_timeline` for the approved account's home timeline or one of its lists |
| Also read followers-only posts you can see                              | `mcp:followers`     | Extends the post visibility of tools the account already granted            |
| Also read direct messages explicitly opened by URL                      | `mcp:direct`        | Extends only `get_post` and `get_thread`                                    |
| Also read stored replies and earlier messages in direct message threads | `mcp:direct-thread` | Extends `get_thread` for threads opened from a direct message               |

Each dashboard permission corresponds to the OAuth scope in the same row.
The permissions do not
imply one another. If a client receives `403 Forbidden` with
`insufficient_scope`, grant the missing permission through OAuth or issue a
replacement manual token. The challenge names only the scope needed by that
tool. An OAuth token carries only requested and approved scopes, so request
any other scopes the client still needs. To enable direct message threads,
request `mcp:read mcp:direct mcp:direct-thread` and approve the connection
with both direct message options selected. If the client cannot request
`mcp:direct-thread`, use a manual token with all three permissions in a client
that accepts a bearer token.

By default every post tool returns public and unlisted posts only. The
followers-only, direct message, and direct message thread permissions start
unchecked. Each extends the access granted by a tool permission.
`mcp:direct` requires `mcp:read`. `mcp:direct-thread` requires both
`mcp:read` and `mcp:direct`. A client receives non-public posts only if the
approved account can see them, and only from Hollo's stored data. Searches,
account post lists, bookmarks, and timelines exclude direct messages. Granting
any of these permissions can expose other people's messages to the client.

`search` and `list_account_posts` read stored data. Post search matches the
title and decoded text. A search page can have fewer matches than requested,
or none, if it reaches the scan limit. A non-null `next_posts_cursor` means
the client can continue searching older posts.

Set `include_pinned` on a
call to `list_account_posts` to include pins separately from the recent posts.
Set `type` to `home` or `list` for `get_timeline`. A list requires exactly one
of `list_id` or `list_name`. If more than one list has the requested name, the
tool returns candidates for the client to choose from.


Remote reads and privacy
------------------------

`get_account` and `get_post` may contact the remote server for a missing item
or when `refresh` is requested. These lookups can save public accounts and
public or unlisted posts to Hollo. A verified account resolved through a
delegated WebFinger handle may be returned without being saved to Hollo.
Protected posts are read locally even
when `refresh` is requested. If a post refresh confirms a temporary failure,
Hollo can return the stored copy with `stale: true`. It does not return the
stored copy when the remote server confirms the post is no longer public or
when its response is inconclusive.

While Hollo checks a stored remote post, it temporarily withholds the
cached copy from MCP reads. If a check is interrupted before Hollo can
record the result, the copy stays hidden from MCP. A later canonical
`get_post` refresh can restore it once Hollo verifies and saves a public
or unlisted version. This does not change Mastodon API reads.

`get_thread` reads only stored posts unless `backfill: true` is requested.
Backfill can fetch and store a bounded set of public and unlisted replies
and ancestors. It also includes stored followers-only relatives when the
client is authorized to read them. With `mcp:direct`, the client can open a
direct message by URL. With `mcp:direct-thread` as well, `get_thread` follows
stored reply links from that message to its ancestors and replies. The
approved account must be the author or a recipient of each direct message
returned. Traversal stops along a path when the next post is inaccessible.
When `get_thread` starts from a public, unlisted, or followers-only post,
the results exclude direct messages. When it starts from a non-public post,
it uses stored data and reports `local_only` if `backfill: true` was requested.
`finished` means the bounded traversal completed, not that Hollo found every
reply. A `partial` result lists reasons such as `limit` or `storage_failed`.
An item with `stored: false` was collected but was not confirmed saved.

Remote servers can see these requests. Hollo does not send the MCP token or
sign remote requests as your account. Some servers require signatures even
for public posts; Hollo may be unable to fetch, refresh, or backfill from
those servers. Remote reads use public HTTPS hostnames on the default port,
not IP literals, and do not follow HTTP redirects. These restrictions apply
even if `ALLOW_PRIVATE_ADDRESS` is enabled elsewhere in Hollo.
