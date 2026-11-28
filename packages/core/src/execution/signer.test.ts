import { createPublicKey, generateKeyPairSync } from "node:crypto";

import { describe, expect, it } from "vitest";

import { authorizeIntent, MemoryAuthorizationStore, startAuthorizer } from "./authorizer.js";
import { encodeBase58 } from "../ingest/base58.js";
import { accountFromLabel, buildTokenTransferMessage } from "./message.js";
import { signAuthorizedMessage, startIsolatedSigner } from "./signer.js";

const control = { mode: "open" as const, bankroll: 20, exitReserve: 5, maxFee: 1 };

function walletKey(): {
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  wallet: string;
  raw: Uint8Array;
} {
  const pair = generateKeyPairSync("ed25519");
  const der = createPublicKey(pair.privateKey).export({ type: "spki", format: "der" });
  const raw = new Uint8Array(der.subarray(der.length - 32));
  return { privateKey: pair.privateKey, wallet: encodeBase58(raw), raw };
}

describe("isolated signer", () => {
  it("signs only after the authorizer consumes the matching message", async () => {
    const { privateKey, wallet, raw } = walletKey();
    const txMessage = buildTokenTransferMessage({
      feePayer: raw,
      source: accountFromLabel("source"),
      destination: accountFromLabel("destination"),
      amount: 5,
      computeUnitLimit: 200_000,
      computeUnitPrice: 1,
    });
    const store = new MemoryAuthorizationStore(control);
    const issued = await authorizeIntent(store, {
      intentId: "intent-1",
      mint: "mint-a",
      purpose: "entry",
      txMessage,
      wallet,
      at: Date.now(),
    });
    expect(issued.ok).toBe(true);
    const authorizer = await startAuthorizer({ port: 0, token: "auth-token", store });
    const signer = await startIsolatedSigner({
      port: 0,
      token: "sign-token",
      authorizerUrl: authorizer.url,
      authorizerToken: "auth-token",
      privateKey,
      signerWallet: wallet,
    });
    const address = new URL(signer.url).hostname;
    expect(address).toBe("127.0.0.1");
    const body = JSON.stringify({
      intentId: "intent-1",
      txMessageBase64: Buffer.from(txMessage).toString("base64"),
      instructions: [{ programId: "ignored", destination: "ignored", amount: 1 }],
    });
    const denied = await fetch(`${signer.url}/sign`, { method: "POST", body });
    expect(denied.status).toBe(401);
    const signed = await fetch(`${signer.url}/sign`, {
      method: "POST",
      headers: { authorization: "Bearer sign-token", "content-type": "application/json" },
      body,
    });
    const first = (await signed.json()) as {
      ok: boolean;
      submit: boolean;
      reason: string;
      signature: string | null;
    };
    expect(first.ok).toBe(true);
    expect(first.submit).toBe(false);
    expect(first.reason).toBe("submission_boundary_held");
    expect(first.signature).toBeTruthy();
    const again = await fetch(`${signer.url}/sign`, {
      method: "POST",
      headers: { authorization: "Bearer sign-token", "content-type": "application/json" },
      body,
    });
    const second = (await again.json()) as { ok: boolean; reason: string; submit: boolean };
    expect(second).toEqual({
      ok: false,
      signature: null,
      reason: "authorization_not_usable",
      submit: false,
    });
    await signer.close();
    await authorizer.close();
  });

  it("rejects a message that does not match the signer wallet", async () => {
    const { privateKey, wallet } = walletKey();
    const other = accountFromLabel("other-wallet");
    const txMessage = buildTokenTransferMessage({
      feePayer: other,
      source: accountFromLabel("source"),
      destination: accountFromLabel("destination"),
      amount: 5,
      computeUnitLimit: 200_000,
      computeUnitPrice: 1,
    });
    const result = await signAuthorizedMessage({
      intentId: "intent-9",
      txMessageBase64: Buffer.from(txMessage).toString("base64"),
      privateKey,
      signerWallet: wallet,
      consume: () => Promise.resolve({ ok: false, reason: "should_not_consume" }),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).not.toBe("should_not_consume");
    expect(result.submit).toBe(false);
  });
});
