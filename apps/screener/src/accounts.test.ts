import { describe, expect, it, vi } from "vitest";
import { readTokenExtensions } from "@fomo/core";
import { loadMintAuthorities, needsMintAccount, parseMintAccount } from "./accounts.js";

describe("mint safety reads", () => {
  const cached = {
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    top10HoldersPct: 10,
    tokenExtension: "clear" as const,
  };

  it("requires an account read when extensions or freeze authority remain unknown", () => {
    expect(needsMintAccount(cached)).toBe(false);
    for (const tokenExtension of [null, undefined, "unknown"] as const) {
      expect(needsMintAccount({ ...cached, tokenExtension })).toBe(true);
    }
    expect(needsMintAccount({ ...cached, freezeAuthorityActive: null })).toBe(true);
    expect(needsMintAccount({ ...cached, top10HoldersPct: null })).toBe(true);
  });

  it("rejects uninitialized and malformed mint base layouts", () => {
    const mint = new Uint8Array(82);
    expect(parseMintAccount(mint)).toBeNull();
    mint[45] = 1;
    expect(parseMintAccount(mint)).toEqual({
      mintAuthorityActive: false,
      freezeAuthorityActive: false,
      supply: 0n,
    });
    for (const offset of [0, 1, 2, 3, 46, 47, 48, 49]) {
      const malformed = mint.slice();
      malformed[offset] = 2;
      expect(parseMintAccount(malformed)).toBeNull();
    }
    expect(parseMintAccount(mint.slice(0, 81))).toBeNull();
    expect(readTokenExtensions(mint.slice(0, 81)).status).toBe("unknown");
  });

  it("bounds a stalled read and counts the attempted request without fabricating facts", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | null | undefined;
      const pending = loadMintAuthorities({
        apiKey: "synthetic-only",
        mints: ["synthetic"],
        fetchImpl: async (_url, options) => {
          signal = options?.signal;
          return await new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect((signal as AbortSignal | undefined)?.aborted).toBe(true);
      expect(await pending).toEqual({ rows: [], credits: 1 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
