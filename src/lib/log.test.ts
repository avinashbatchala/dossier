import { afterEach, describe, expect, it, vi } from "vitest";

import { logServerError } from "./log";

afterEach(() => vi.restoreAllMocks());

describe("logServerError", () => {
  it("keeps the first line, and Prisma's figures without its strings (public #176)", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = Object.assign(new Error("\nInvalid `tx.profile.findMany()` invocation\n{ where: { email: \"someone@example.com\" } }"), {
      name: "PrismaClientKnownRequestError",
      code: "P2028",
      meta: { modelName: "Profile", timeout: 5000, timeTaken: 5324 },
    });
    error.stack = "";
    logServerError("nightly backup", error);
    expect(logged).toHaveBeenCalledWith("[nightly backup] PrismaClientKnownRequestError (P2028): [timeout 5000, timeTaken 5324]");
  });

  it("logs a plain error's first line", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("Something broke\nwith data on the next line");
    error.stack = "";
    logServerError("here", error);
    expect(logged).toHaveBeenCalledWith("[here] Error: Something broke");
  });
});
