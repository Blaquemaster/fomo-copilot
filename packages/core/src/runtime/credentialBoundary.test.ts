import { describe, expect, it } from "vitest";
import { assertCredentialBoundary } from "./credentialBoundary.js";

describe("execution credential boundaries", () => {
  it("allows only each process's required credentials", () => {
    expect(() =>
      assertCredentialBoundary("executor", {
        DATABASE_URL: "worker",
        SIGNER_TOKEN: "s",
        AUTHORIZER_TOKEN: "a",
      }),
    ).not.toThrow();
    expect(() =>
      assertCredentialBoundary("authorizer", { DATABASE_URL: "authorizer", AUTHORIZER_TOKEN: "a" }),
    ).not.toThrow();
    expect(() =>
      assertCredentialBoundary("signer", { SIGNER_TOKEN: "s", AUTHORIZER_TOKEN: "a" }),
    ).not.toThrow();
  });
  it("refuses inherited admin, sibling database and private-key material", () => {
    for (const service of ["executor", "authorizer", "signer", "outcomes"] as const) {
      for (const name of [
        "POSTGRES_PASSWORD",
        "INGEST_ROLE_PASSWORD",
        "AUTHORIZER_DATABASE_URL",
        "RECEIPT_DATABASE_URL",
        "SIGNER_SEED",
        "WALLET_PRIVATE_KEY",
      ]) {
        expect(() => assertCredentialBoundary(service, { [name]: "secret-marker" })).toThrow(
          "unrelated credentials",
        );
      }
    }
    expect(() => assertCredentialBoundary("signer", { DATABASE_URL: "secret-marker" })).toThrow(
      "unrelated credentials",
    );
    expect(() => assertCredentialBoundary("authorizer", { SIGNER_TOKEN: "secret-marker" })).toThrow(
      "unrelated credentials",
    );
    for (const key of ["SIGNER_TOKEN", "AUTHORIZER_TOKEN", "TELEGRAM_BOT_TOKEN"]) {
      expect(() => assertCredentialBoundary("outcomes", { [key]: "secret-marker" })).toThrow(
        "unrelated credentials",
      );
    }
  });
});
