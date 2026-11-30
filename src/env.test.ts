import { afterEach, describe, expect, it, vi } from "vitest";

const variable = "MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("MCP OAuth access token lifetime", () => {
  it.each([
    [undefined, 3600],
    ["  ", 3600],
    ["120", 120],
    ["2147483647", 2_147_483_647],
  ])("sets the lifetime for %s", async (value, expected) => {
    vi.stubEnv(variable, value);
    const env = await import("./env");
    expect(env.MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS).toBe(expected);
  });

  it.each(["0", "-5", "1.5", "1e3", "2147483648", "NaN"])(
    "rejects %s",
    async (value) => {
      vi.stubEnv(variable, value);
      await expect(import("./env")).rejects.toThrow(variable);
    },
  );
});

describe("MCP OAuth maximum connection lifetime", () => {
  const variable = "MCP_OAUTH_MAX_CONNECTION_TTL_DAYS";

  it.each([
    [undefined, 90],
    ["7", 7],
    ["24855", 24_855],
  ])("sets the maximum for %s", async (value, expected) => {
    vi.stubEnv(variable, value);
    expect((await import("./env")).MCP_OAUTH_MAX_CONNECTION_TTL_DAYS).toBe(
      expected,
    );
  });

  it.each(["0", "1.5", "24856"])("rejects %s", async (value) => {
    vi.stubEnv(variable, value);
    await expect(import("./env")).rejects.toThrow(variable);
  });
});
