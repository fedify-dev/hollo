---
links:
  '#707': https://github.com/fedify-dev/hollo/issues/707
  '#708': https://github.com/fedify-dev/hollo/pull/708
  '#711': https://github.com/fedify-dev/hollo/pull/711
  '#712': https://github.com/fedify-dev/hollo/pull/712
---
 -  Added an opt-in Model Context Protocol (MCP) endpoint at `/mcp`.  Set
    `MCP=true` to enable it and open **MCP** in the dashboard to issue or
    revoke manual access tokens or preregister an OAuth client.  Clients that
    publish a Client ID Metadata Document can connect without preregistration.
    Hollo accepts the public-client OAuth method advertised by ChatGPT.
    The tools can search public and unlisted posts and look up accounts and
    threads.  Separate permissions grant access to bookmarks and timelines.
    Optional permissions let clients read followers-only posts you can see
    and open direct messages by URL.  A separate permission lets clients read
    stored replies and ancestors when opening a direct message thread.  The
    tools cannot post, follow, or take
    other actions as you.  [[#707], [#708], [#711], [#712]]

    Set `MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS` to change the default
    one-hour lifetime of new MCP OAuth access tokens.  Clients that support
    refresh can stay connected across access-token expiry.  Choose the
    renewal window and maximum connection lifetime when authorizing, and
    disconnect individual OAuth connections from the dashboard.  The
    operator can cap new connections with `MCP_OAUTH_MAX_CONNECTION_TTL_DAYS`.
