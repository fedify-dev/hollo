import { createHmac } from "node:crypto";

import { hash, verify } from "argon2";
import { parseSigned, serializeSigned } from "hono/utils/cookie";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase } from "../../tests/helpers";
import {
  bearerAuthorization,
  createAccount,
  createOAuthApplication,
  getAccessToken,
} from "../../tests/helpers/oauth";
import { db, postgres } from "../db";
import { SECRET_KEY } from "../env";
import rootApp from "../index";
import { credentials, totps } from "../schema";
import app from "./index";

const { logQuery } = vi.hoisted(() => ({ logQuery: vi.fn() }));
vi.mock("@logtape/drizzle-orm", () => ({ getLogger: () => ({ logQuery }) }));

vi.mock("argon2", async (importOriginal) => {
  const actual = await importOriginal<typeof import("argon2")>();
  return { ...actual, verify: vi.fn(actual.verify) };
});

const email = "owner@example.com";
const currentPassword = "original-password";
const newPassword = "  새로운 password  ";
const origin = "https://hollo.test";
const loginSession = "2026-11-28T00:00:00.000Z";
const noticeKey = createHmac("sha256", SECRET_KEY)
  .update("hollo:password-changed-cookie")
  .digest("hex");

async function signedCookie(name: string, value: string, key = SECRET_KEY) {
  return (await serializeSigned(name, value, key)).split(";", 1)[0];
}

function passwordForm(current = currentPassword, replacement = newPassword) {
  return new URLSearchParams({
    current_password: current,
    new_password: replacement,
    new_password_confirm: replacement,
  });
}

function submit(body: BodyInit, headers: HeadersInit = {}) {
  return app.request(origin + "/auth", { method: "POST", body, headers });
}

async function signIn(password: string) {
  return app.request(origin + "/login", {
    method: "POST",
    body: new URLSearchParams({ email, password }),
    headers: { Origin: origin },
  });
}

describe("admin password change", () => {
  let originalHash: string;
  let loginCookie: string;
  let headers: HeadersInit;

  beforeEach(async () => {
    await cleanDatabase();
    originalHash = await hash(currentPassword);
    await db.insert(credentials).values({ email, passwordHash: originalHash });
    loginCookie = await signedCookie("login", loginSession);
    headers = { Cookie: loginCookie, Origin: origin };
    logQuery.mockClear();
  });

  it("changes the password, keeps sessions, and shows success once", async () => {
    const signedIn = await signIn(currentPassword);
    expect(signedIn.status).toBe(302);
    const otherSession = signedIn.headers.get("Set-Cookie")!.split(";", 1)[0];

    const response = await submit(passwordForm(), headers);
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/auth");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const notice = response.headers.get("Set-Cookie")!;
    expect(notice).toMatch(/^password_changed=/);
    expect(notice).toContain("Path=/auth");
    expect(notice).toContain("Max-Age=60");
    expect(notice).toContain("HttpOnly");
    expect(notice).toContain("SameSite=Lax");
    expect(notice).toContain("Secure");
    expect(
      (await parseSigned(notice.split(";", 1)[0], SECRET_KEY)).password_changed,
    ).toBe(false);

    const page = await app.request(origin + "/auth", {
      headers: { Cookie: `${loginCookie}; ${notice.split(";", 1)[0]}` },
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("private, no-store");
    expect(page.headers.get("Set-Cookie")).toMatch(
      /^password_changed=;.*Max-Age=0.*Path=\/auth/,
    );
    const html = await page.text();
    expect(html).toContain("Password changed.");
    const form = html.match(
      /<form\b[^>]* action="\/auth"[^>]*>[\s\S]*?<\/form>/,
    )?.[0];
    expect(form).toContain('method="post"');
    expect(
      Array.from(
        form!.matchAll(/<input\b[^>]* name="([^"]+)"/g),
        ([, name]) => name,
      ),
    ).toEqual(["current_password", "new_password", "new_password_confirm"]);

    for (const cookie of [loginCookie, otherSession]) {
      const reload = await app.request(origin + "/auth", {
        headers: { Cookie: cookie },
      });
      expect(reload.status).toBe(200);
      expect(await reload.text()).not.toContain("Password changed.");
    }

    expect((await signIn(currentPassword)).status).toBe(400);
    expect((await signIn(newPassword.trim())).status).toBe(400);
    expect((await signIn(newPassword)).status).toBe(302);
    expect(logQuery).toHaveBeenCalled();
    expect(JSON.stringify(logQuery.mock.calls)).not.toContain(originalHash);
    const stored = await db.query.credentials.findFirst();
    expect(JSON.stringify(logQuery.mock.calls)).not.toContain(
      stored!.passwordHash,
    );
  });

  it.each([
    [
      "missing current password",
      "current_password",
      [],
      "Enter the current password.",
    ],
    [
      "duplicate current password",
      "current_password",
      [currentPassword, currentPassword],
      "Enter the current password.",
    ],
    [
      "incorrect password",
      "current_password",
      ["incorrect-password"],
      "Current password is incorrect.",
    ],
    [
      "short replacement",
      "new_password",
      ["12345"],
      "Use at least 6 characters.",
    ],
    [
      "confirmation mismatch",
      "new_password_confirm",
      ["not-the-same"],
      "Passwords do not match.",
    ],
    [
      "missing confirmation",
      "new_password_confirm",
      [],
      "Confirm the new password.",
    ],
  ])(
    "rejects %s without storing or echoing passwords",
    async (_, field, values, message) => {
      const form = passwordForm();
      form.delete(field);
      for (const value of values) form.append(field, value);

      const response = await submit(form, headers);
      expect(response.status).toBe(400);
      expect(response.headers.get("Set-Cookie")).toBeNull();
      const html = await response.text();
      const invalidInput = Array.from(
        html.matchAll(/<input\b[^>]*>/g),
        ([input]) => input,
      ).find((input) => input.includes(`name="${field}"`));
      expect(invalidInput).toContain('aria-invalid="true"');
      const description = invalidInput?.match(
        /aria-describedby="([^"]+)"/,
      )?.[1];
      expect(description).toBeDefined();
      const errors = Array.from(
        html.matchAll(/<p\b[^>]* id="([^"]+)"[^>]*>([^<]*)<\/p>/g),
      );
      expect(errors.find(([, id]) => id === description)?.[2]).toBe(message);
      expect(html).not.toContain(currentPassword);
      expect(html).not.toContain(newPassword.trim());
      expect((await db.query.credentials.findFirst())?.passwordHash).toBe(
        originalHash,
      );
    },
  );

  it("rejects choosing the current password again", async () => {
    const response = await submit(
      passwordForm(currentPassword, currentPassword),
      headers,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Choose a different password.");
    expect((await db.query.credentials.findFirst())?.passwordHash).toBe(
      originalHash,
    );
  });

  it.each(["", "short"])(
    "accepts the existing password %j with a six-character replacement",
    async (legacyPassword) => {
      await db
        .update(credentials)
        .set({ passwordHash: await hash(legacyPassword) });
      const response = await submit(
        passwordForm(legacyPassword, "six123"),
        headers,
      );
      expect(response.status).toBe(303);
      expect((await signIn("six123")).status).toBe(302);
    },
  );

  it("requires same-origin form data and a dashboard login", async () => {
    const crossSite = await submit(passwordForm(), {
      Cookie: loginCookie,
      Origin: "https://other.example",
    });
    expect(crossSite.status).toBe(403);
    expect((await submit(passwordForm(), { Cookie: loginCookie })).status).toBe(
      403,
    );
    const unauthenticated = await submit(passwordForm(), { Origin: origin });
    expect(unauthenticated.status).toBe(302);
    expect(unauthenticated.headers.get("Location")).toBe(
      `/login?next=${encodeURIComponent(origin + "/auth")}`,
    );
    const json = await submit("{}", {
      ...headers,
      "Content-Type": "application/json",
    });
    expect(json.status).toBe(415);
    expect((await db.query.credentials.findFirst())?.passwordHash).toBe(
      originalHash,
    );
  });

  it("returns a form error if reading the body fails", async () => {
    const request = new Request(origin + "/auth", {
      method: "POST",
      body: passwordForm(),
      headers,
    });
    vi.spyOn(request, "formData").mockRejectedValueOnce(
      new TypeError("Body read failed"),
    );
    const response = await app.request(request);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Invalid form data.");
    expect((await db.query.credentials.findFirst())?.passwordHash).toBe(
      originalHash,
    );
  });

  it("reports a generic failure without exposing the database error", async () => {
    const unsafe = postgres.unsafe.bind(postgres);
    const query = vi
      .spyOn(postgres, "unsafe")
      .mockImplementation((statement, parameters, options) => {
        if (statement.startsWith('update "credentials"')) {
          throw new Error(`Database write failed with ${parameters}`);
        }
        return unsafe(statement, parameters, options);
      });
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const response = await submit(passwordForm(), headers);
      expect(response.status).toBe(500);
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(await response.text()).not.toContain(originalHash);
      expect(consoleError.mock.calls.flat()).toContainEqual(
        new Error("Failed to change the administrator password."),
      );
      expect(JSON.stringify(logQuery.mock.calls)).not.toContain(originalHash);
      expect((await db.query.credentials.findFirst())?.passwordHash).toBe(
        originalHash,
      );
    } finally {
      consoleError.mockRestore();
      query.mockRestore();
    }
  });

  it("requires the configured second factor and accepts a passkey session", async () => {
    await db.insert(totps).values({
      issuer: "Hollo",
      label: email,
      algorithm: "SHA1",
      digits: 6,
      period: 30,
      secret: "JBSWY3DPEHPK3PXP",
    });
    const pending = await submit(passwordForm(), headers);
    expect(pending.status).toBe(302);
    expect(pending.headers.get("Location")).toContain("/login/otp?");
    expect((await db.query.credentials.findFirst())?.passwordHash).toBe(
      originalHash,
    );

    const passkeyCookie = await signedCookie(
      "passkey",
      `${loginSession} passkey`,
    );
    const confirmed = await submit(passwordForm(), {
      Origin: origin,
      Cookie: `${loginCookie}; ${passkeyCookie}`,
    });
    expect(confirmed.status).toBe(303);
    expect(await db.$count(totps)).toBe(1);
  });

  it("preserves an authorized app's token and does not accept it as a login", async () => {
    const owner = await createAccount({ username: "owner" });
    const oauthApp = await createOAuthApplication({
      scopes: ["read:accounts"],
    });
    const token = await getAccessToken(oauthApp, owner, ["read:accounts"]);
    const authorization = bearerAuthorization(token);

    const denied = await submit(passwordForm(), {
      Origin: origin,
      Authorization: authorization,
    });
    expect(denied.status).toBe(302);
    expect((await db.query.credentials.findFirst())?.passwordHash).toBe(
      originalHash,
    );
    expect((await submit(passwordForm(), headers)).status).toBe(303);

    const profile = await rootApp.request(
      origin + "/api/v1/accounts/verify_credentials",
      {
        headers: { Authorization: authorization },
      },
    );
    expect(profile.status).toBe(200);
  });

  it("does not write when the administrator credential is ambiguous or missing", async () => {
    await db
      .insert(credentials)
      .values({ email: "other@example.com", passwordHash: originalHash });
    expect((await submit(passwordForm(), headers)).status).toBe(409);
    const rows = await db.query.credentials.findMany();
    expect(rows.map((row) => row.passwordHash)).toEqual([
      originalHash,
      originalHash,
    ]);

    await db.delete(credentials);
    const missing = await submit(passwordForm(), headers);
    expect(missing.status).toBe(303);
    expect(missing.headers.get("Location")).toBe("/setup");
  });

  it.each(["bad signature", "expired", "another session", "URL alone"])(
    "does not show success for %s",
    async (scenario) => {
      const expires =
        scenario === "expired" ? Date.now() - 1 : Date.now() + 1000;
      const session = scenario === "another session" ? "other" : loginSession;
      const notice =
        scenario === "bad signature"
          ? "password_changed=invalid.signature"
          : await signedCookie(
              "password_changed",
              `password_changed|${session}|${expires}`,
              noticeKey,
            );
      const page = await app.request(origin + "/auth?password=changed", {
        headers: {
          Cookie:
            scenario === "URL alone"
              ? loginCookie
              : `${loginCookie}; ${notice}`,
        },
      });
      expect(page.status).toBe(200);
      expect(await page.text()).not.toContain("Password changed.");
    },
  );

  it("only stores the first update when both requests verified the old password", async () => {
    const actual = await vi.importActual<typeof import("argon2")>("argon2");
    const barrier = Promise.withResolvers<void>();
    let verifiedCount = 0;
    const verifyTogether: typeof verify = async (...args) => {
      const matches = await actual.verify(...args);
      if (++verifiedCount === 2) barrier.resolve();
      await barrier.promise;
      return matches;
    };
    vi.mocked(verify)
      .mockImplementationOnce(verifyTogether)
      .mockImplementationOnce(verifyTogether);
    const replacements = [newPassword, "another-password"];
    const responses = await Promise.all(
      replacements.map((replacement) =>
        submit(passwordForm(currentPassword, replacement), headers),
      ),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([
      303, 409,
    ]);
    for (const [index, response] of responses.entries()) {
      expect((await signIn(replacements[index])).status).toBe(
        response.status === 303 ? 302 : 400,
      );
    }
  });
});
