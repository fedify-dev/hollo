---
title: Connect an MCP client
description: Enable Hollo's read-only MCP endpoint and connect with OAuth or a manual token.
---

The [Model Context Protocol (MCP)] lets a client search public posts, look up
accounts and threads, and read public posts from your bookmarks and timelines.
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
declare `client_id` (exactly the document URL), `client_name`, `redirect_uris`,
and `token_endpoint_auth_method: "none"`. Use a document path on a public HTTPS
hostname at the default port. Hollo accepts up to 32 KiB of uncompressed
`application/json` and does not follow redirects. If you include `grant_types`
or `response_types`, they must list `authorization_code` or `code`,
respectively. Add the `/mcp` URL to the client and follow its sign-in prompt.

If the client accepts a preregistered client ID instead, open **MCP** in the
dashboard, fill in **Client name** and one exact **Callback URL**, and copy
the assigned client ID into the client's configuration. For both methods, the
redirect URL must exactly match a URL registered in the metadata document or
the dashboard, except that an HTTP callback to `127.0.0.1`, `[::1]`, or
`localhost` may use a different port. The client must send the exact URL it
used in the authorization request when exchanging the code for a token. Every
registered redirect URL must use HTTPS, or HTTP with a loopback address.

The MCP OAuth issuer is `/oauth/mcp`, separate from Hollo's Mastodon-compatible
OAuth issuer. It supports the authorization code flow with `S256` PKCE.
Clients must request one or more supported scopes and no unknown scopes.
They must supply the exact `/mcp`
URL as `resource` in both the authorization and token requests. Hollo does not
support Dynamic Client Registration. OAuth access tokens expire after one hour
and there are no refresh tokens, so clients must authorize again. Clients can
revoke their tokens through the OAuth issuer; the dashboard manages only manual
tokens. Use a manual token if your client cannot meet these requirements.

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

| Dashboard permission                                 | OAuth scope     | Tools                                                                       |
| ---------------------------------------------------- | --------------- | --------------------------------------------------------------------------- |
| Search and look up public posts and accounts         | `mcp:read`      | `search`, `get_account`, `get_post`, `get_thread`, `list_account_posts`     |
| Read bookmarks containing public posts               | `mcp:bookmarks` | `list_bookmarks` for the approved account                                   |
| Read home and list timelines containing public posts | `mcp:timelines` | `get_timeline` for the approved account's home timeline or one of its lists |

Each dashboard permission corresponds to the OAuth scope in the same row.
The permissions do not
imply one another. If a client receives `403 Forbidden` with
`insufficient_scope`, grant the missing permission through OAuth or issue a
replacement manual token. The challenge names only the scope needed by that
tool. An OAuth token carries only the scopes requested in its authorization,
so request any other scopes the client still needs. `list_bookmarks` and
`get_timeline` return only
public posts, even when the underlying collection contains non-public posts.

`search` and `list_account_posts` read stored data. Set `include_pinned` on a
call to `list_account_posts` to include pins separately from the recent posts.
Set `type` to `home` or `list` for `get_timeline`. A list requires exactly one
of `list_id` or `list_name`. If more than one list has the requested name, the
tool returns candidates for the client to choose from.


Remote reads and privacy
------------------------

`get_account` and `get_post` may contact the remote server for a missing item
or when `refresh` is requested. These lookups can save public accounts and
posts to Hollo. If a post refresh confirms a temporary failure, Hollo can
return the stored copy with `stale: true`. It does not return the stored copy
when the remote server confirms the post is no longer public or when its
response is inconclusive.

`get_thread` reads only stored posts unless `backfill: true` is requested.
Backfill can fetch and store a bounded set of public replies and ancestors.
`finished` means the bounded traversal completed, not that Hollo found every
reply. A `partial` result lists reasons such as `limit` or `storage_failed`.
An item with `stored: false` was collected but was not confirmed saved.

Remote servers can see these requests. Hollo does not send the MCP token or
sign remote requests as your account. Some servers require signatures even
for public posts; Hollo may be unable to fetch, refresh, or backfill from
those servers. Remote reads use public HTTPS hostnames on the default port,
not IP literals, and do not follow HTTP redirects. These restrictions apply
even if `ALLOW_PRIVATE_ADDRESS` is enabled elsewhere in Hollo.
