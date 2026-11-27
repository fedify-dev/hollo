---
links:
  '#707': https://github.com/fedify-dev/hollo/issues/707
---
 -  Added an opt-in Model Context Protocol (MCP) endpoint at `/mcp`.  Set
    `MCP=true` to enable it and open **MCP** in the dashboard to issue or
    revoke manual access tokens or preregister an OAuth client.  Clients that
    publish a Client ID Metadata Document can connect without preregistration.
    The tools can search public posts and look up accounts and threads.
    Separate permissions grant access to public posts in bookmarks and
    timelines.  The tools cannot post, follow, or take other actions as you.
    [[#707], [PR #708]]

[PR #708]: https://github.com/fedify-dev/hollo/pull/708
