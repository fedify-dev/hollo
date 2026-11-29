import type { McpScope } from "./schema";

export const mcpScopeLabels: Record<McpScope, string> = {
  "mcp:read": "Search and look up public and unlisted posts and accounts",
  "mcp:bookmarks": "Read bookmarks",
  "mcp:timelines": "Read home and list timelines",
  "mcp:followers": "Also read followers-only posts you can see",
  "mcp:direct": "Also read direct messages explicitly opened by URL",
};

export const mcpProtectedScopes = ["mcp:followers", "mcp:direct"] as const;

export function isMcpProtectedScope(
  scope: McpScope,
): scope is (typeof mcpProtectedScopes)[number] {
  return mcpProtectedScopes.some((candidate) => candidate === scope);
}

export function mcpScopeDependencyError(scopes: readonly McpScope[]) {
  if (scopes.includes("mcp:direct") && !scopes.includes("mcp:read")) {
    return "Direct Messages requires the search and lookup permission (mcp:read).";
  }
  if (scopes.every(isMcpProtectedScope)) {
    return "Select at least one search, bookmarks, or timelines permission.";
  }
}

export const mcpProtectedScopeWarning =
  "These permissions can share non-public posts, including messages from other people, with the client.";

export interface McpPostPermissions {
  followers?: boolean;
  direct?: boolean;
}
