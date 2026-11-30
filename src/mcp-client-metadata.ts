import { get } from "node:https";
import { isIP } from "node:net";

import { z } from "zod";

import { lookupMcpPublicAddress } from "./mcp-public-address";

const maxDocumentBytes = 32 * 1024;
const timeoutMs = 5000;

export const mcpClientName = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((name) => name.isWellFormed() && !name.includes("\0"));

export const mcpRedirectUri = z
  .string()
  .max(2048)
  .refine((value) => {
    if (
      !value.isWellFormed() ||
      value.includes("\0") ||
      value.trim() !== value ||
      !URL.canParse(value)
    )
      return false;
    const url = new URL(value);
    return (
      !value.includes("#") &&
      !["code", "state", "iss", "error", "error_description", "error_uri"].some(
        (key) => url.searchParams.has(key),
      ) &&
      url.username === "" &&
      url.password === "" &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
    );
  });

export function parseMcpClientMetadataUrl(value: string): URL | null {
  if (value.length > 2048 || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (
    url.href !== value ||
    url.protocol !== "https:" ||
    url.pathname === "/" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    value.includes("#") ||
    isIP(url.hostname) !== 0 ||
    url.hostname.startsWith("[") ||
    !url.hostname.includes(".") ||
    url.hostname.endsWith(".local")
  ) {
    return null;
  }
  return url;
}

const clientSchema = z.object({
  client_id: z.string().max(2048),
  client_name: mcpClientName,
  redirect_uris: z.array(mcpRedirectUri).min(1).max(16),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
});

interface McpClientMetadata {
  name: string;
  redirectUris: string[];
  supportsRefresh?: boolean;
}

export async function loadMcpClientMetadata(
  clientId: string,
  signal: AbortSignal,
  loadDocument = fetchMetadataDocument,
): Promise<McpClientMetadata | null> {
  const url = parseMcpClientMetadataUrl(clientId);
  if (url == null) return null;

  try {
    const document = clientSchema.safeParse(await loadDocument(url, signal));
    if (!document.success) return null;
    const value = document.data;
    // The supported methods list takes precedence over the legacy preference.
    const authMethods = value.token_endpoint_auth_methods_supported ?? [
      value.token_endpoint_auth_method ?? "none",
    ];
    if (
      value.client_id !== clientId ||
      !authMethods.includes("none") ||
      value.grant_types?.includes("authorization_code") === false ||
      value.response_types?.includes("code") === false
    ) {
      return null;
    }
    return {
      name: value.client_name,
      redirectUris: value.redirect_uris,
      ...(value.grant_types?.includes("refresh_token")
        ? { supportsRefresh: true }
        : {}),
    };
  } catch {
    return null;
  }
}

function fetchMetadataDocument(url: URL, requestSignal: AbortSignal) {
  const signal = AbortSignal.any([
    requestSignal,
    AbortSignal.timeout(timeoutMs),
  ]);
  return new Promise<unknown>((resolve, reject) => {
    const request = get(
      url,
      {
        agent: false,
        headers: { Accept: "application/json" },
        signal,
        lookup: lookupMcpPublicAddress,
      },
      (response) => {
        response.on("error", reject);
        const mediaType = response.headers["content-type"]
          ?.split(";", 1)[0]
          .trim()
          .toLowerCase();
        // Neither redirects nor compressed responses are needed for CIMD.
        if (
          response.statusCode !== 200 ||
          mediaType !== "application/json" ||
          response.headers["content-encoding"] != null ||
          Number(response.headers["content-length"]) > maxDocumentBytes
        ) {
          request.destroy(new Error("Invalid metadata response"));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxDocumentBytes) {
            request.destroy(new Error("Metadata response exceeds limit"));
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () => {
          try {
            resolve(
              JSON.parse(
                new TextDecoder("utf-8", { fatal: true }).decode(
                  Buffer.concat(chunks),
                ),
              ),
            );
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on("error", reject);
  });
}
