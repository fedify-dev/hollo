export function getMcpBearerCredential(request: Request): string | undefined {
  return /^Bearer +([^\s]+)$/i.exec(
    request.headers.get("Authorization") ?? "",
  )?.[1];
}
