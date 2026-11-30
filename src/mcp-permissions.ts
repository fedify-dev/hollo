import { mcpScopeEnum, type McpScope } from "./schema";

// Advertise and accept the expansion once thread traversal supports it.
export const mcpSupportedScopes = mcpScopeEnum.enumValues.filter(
  (scope): boolean => scope !== "mcp:direct-thread",
);

export const mcpScopeLabels: Record<McpScope, string> = {
  "mcp:read": "Search and look up public and unlisted posts and accounts",
  "mcp:bookmarks": "Read bookmarks",
  "mcp:timelines": "Read home and list timelines",
  "mcp:followers": "Also read followers-only posts you can see",
  "mcp:direct": "Also read direct messages explicitly opened by URL",
  "mcp:direct-thread":
    "Also read stored replies and earlier messages in direct message threads",
};

export const mcpProtectedScopes = [
  "mcp:followers",
  "mcp:direct",
  "mcp:direct-thread",
] as const;

export function isMcpProtectedScope(
  scope: McpScope,
): scope is (typeof mcpProtectedScopes)[number] {
  return mcpProtectedScopes.some((candidate) => candidate === scope);
}

export function mcpScopeDependencyError(scopes: readonly McpScope[]) {
  if (
    scopes.includes("mcp:direct-thread") &&
    (!scopes.includes("mcp:read") || !scopes.includes("mcp:direct"))
  ) {
    return {
      kind: "direct_thread_prerequisite",
      message:
        "Reading direct message threads requires both search and lookup and direct message permissions.",
    } as const;
  }
  if (scopes.includes("mcp:direct") && !scopes.includes("mcp:read")) {
    return {
      kind: "direct_prerequisite",
      message:
        "Direct Messages requires the search and lookup permission (mcp:read).",
    } as const;
  }
  if (scopes.every(isMcpProtectedScope)) {
    return {
      kind: "tool_permission_required",
      message:
        "Select at least one search, bookmarks, or timelines permission.",
    } as const;
  }
}

export const mcpProtectedScopeWarning =
  "These permissions can share non-public posts, including messages from other people, with the client.";

export interface McpPostPermissions {
  followers?: boolean;
  direct?: boolean;
}
