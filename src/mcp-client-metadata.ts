import { lookup } from "node:dns";
import { get } from "node:https";
import { isIP } from "node:net";

import {
  isValidPublicIPv4Address,
  isValidPublicIPv6Address,
} from "@fedify/vocab-runtime";
import { z } from "zod";

const maxDocumentBytes = 32 * 1024;
const timeoutMs = 5000;

export const mcpRedirectUri = z
  .string()
  .max(2048)
  .refine((value) => {
    if (value.trim() !== value || !URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      !value.includes("#") &&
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
  client_name: z.string().trim().min(1).max(128),
  redirect_uris: z.array(mcpRedirectUri).min(1).max(16),
  token_endpoint_auth_method: z.literal("none"),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
});

export async function loadMcpClientMetadata(
  clientId: string,
  signal: AbortSignal,
  loadDocument = fetchMetadataDocument,
) {
  const url = parseMcpClientMetadataUrl(clientId);
  if (url == null) return null;

  try {
    const document = clientSchema.safeParse(await loadDocument(url, signal));
    if (!document.success) return null;
    const value = document.data;
    if (
      value.client_id !== clientId ||
      value.grant_types?.includes("authorization_code") === false ||
      value.response_types?.includes("code") === false
    ) {
      return null;
    }
    return { name: value.client_name, redirectUris: value.redirect_uris };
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
        // Use the address returned by this validated lookup for the actual
        // socket, rather than resolving again after the check. TLS still
        // authenticates the original URL's hostname.
        lookup(hostname, options, callback) {
          lookup(hostname, { all: true }, (error, addresses) => {
            if (error != null) return callback(error, "", 0);
            const first = addresses[0];
            if (
              first == null ||
              !addresses.every(({ address, family }) =>
                family === 4
                  ? isValidPublicIPv4Address(address)
                  : family === 6 && isValidPublicIPv6Address(address),
              )
            ) {
              return callback(new Error("Non-public destination"), "", 0);
            }
            if (options.all) callback(null, addresses);
            else {
              const selected =
                addresses.find(({ family }) => options.family === family) ??
                first;
              callback(null, selected.address, selected.family);
            }
          });
        },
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
