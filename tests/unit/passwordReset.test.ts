import crypto from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { tasks, findOne, updateOne } = vi.hoisted(() => ({
  tasks: [] as Array<() => Promise<void>>,
  findOne: vi.fn(),
  updateOne: vi.fn(),
}));

vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => tasks.push(task),
}));
vi.mock("@/lib/mongodb", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/rateLimitGuard", () => ({ enforceRateLimit: () => null }));
vi.mock("@/models/User", () => ({ default: { findOne, updateOne } }));

import { POST } from "@/app/api/password/forgot/route";

function request(email = "a@test.com") {
  return new Request("https://evil.example/api/password/forgot", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

function account(expiresAt: Date | null = null) {
  return {
    _id: "user1",
    email: "a@test.com",
    passwordResetTokenHash: "",
    passwordResetExpiresAt: expiresAt,
    save: vi.fn(),
  };
}

describe("POST /api/password/forgot in production", () => {
  const fetchMock = vi.fn();
  let logs: string[];

  beforeEach(() => {
    tasks.length = 0;
    logs = [];
    vi.resetAllMocks();
    updateOne.mockResolvedValue({});
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("RESEND_API_KEY", "test-key");
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logs.push(JSON.stringify(args));
      });
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("emails a working link on the real site and never logs or returns it", async () => {
    const user = account();
    findOne.mockResolvedValue(user);

    const body = await (await POST(request())).json();
    await tasks[0]();

    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    const token = sent.text.match(/token=([0-9a-f]{64})/)[1];
    expect(sent.to).toEqual(["a@test.com"]);
    expect(sent.text).toContain("https://www.veriverse.io/reset-password?token=");
    expect(sent.html).not.toContain("evil.example");
    expect(crypto.createHash("sha256").update(token).digest("hex")).toBe(
      user.passwordResetTokenHash
    );
    expect(body.resetUrl).toBeUndefined();
    expect(logs.join()).not.toContain(token);
  });

  it("answers the same way for an unknown email and sends nothing", async () => {
    findOne.mockResolvedValue(account());
    const known = await (await POST(request())).json();
    tasks.length = 0;
    findOne.mockResolvedValue(null);
    const unknown = await (await POST(request("nobody@test.com"))).json();

    expect(unknown).toEqual(known);
    expect(tasks).toHaveLength(0);
  });

  it("does not send a second email within a minute", async () => {
    findOne.mockResolvedValue(account(new Date(Date.now() + 30 * 60 * 1000 - 5_000)));
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(tasks).toHaveLength(0);
  });

  it("clears the token and logs no link when sending fails", async () => {
    const user = account();
    findOne.mockResolvedValue(user);
    fetchMock.mockResolvedValue({ ok: false, status: 500 });

    await POST(request());
    await tasks[0]();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "user1", passwordResetTokenHash: user.passwordResetTokenHash },
      { $set: { passwordResetTokenHash: "", passwordResetExpiresAt: null } }
    );
    expect(logs.join()).not.toContain("token=");
  });

  it("says so plainly when email is not set up", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(findOne).not.toHaveBeenCalled();
  });
});
