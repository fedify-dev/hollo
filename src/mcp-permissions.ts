import type { McpScope } from "./schema";

export const mcpScopeLabels: Record<McpScope, string> = {
  "mcp:read": "Search and look up public and unlisted posts and accounts",
  "mcp:bookmarks": "Read bookmarks",
  "mcp:timelines": "Read home and list timelines",
  "mcp:followers": "Also read followers-only posts you can see",
  "mcp:direct": "Also read direct messages in posts or threads opened by URL",
};

export const mcpProtectedScopes = ["mcp:followers", "mcp:direct"] as const;

export function isMcpProtectedScope(
  scope: McpScope,
): scope is (typeof mcpProtectedScopes)[number] {
  return scope === "mcp:followers" || scope === "mcp:direct";
}

export const mcpProtectedScopeWarning =
  "These permissions can share non-public posts, including messages from other people, with the client.";

export interface McpPostPermissions {
  followers?: boolean;
  direct?: boolean;
}
