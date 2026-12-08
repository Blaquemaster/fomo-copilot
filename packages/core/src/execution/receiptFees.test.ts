import { describe, expect, it } from "vitest";
import { jsonRpcReceiptFees, parseReceiptFee } from "./receiptFees.js";
import { receiptFixture } from "./receiptFees.testSupport.js";

describe("finalized receipt fee contract", () => {
  it("binds native fees to the authorized message, payer and cryptographic signature", () => {
    const f = receiptFixture();
    expect(parseReceiptFee(f.result(), f.identity)).toMatchObject({
      state: "confirmed",
      feeLamports: "5000",
      slot: 1234,
    });
    expect(parseReceiptFee(f.result(0), f.identity)).toMatchObject({
      state: "confirmed",
      feeLamports: "0",
    });
    expect(
      parseReceiptFee(f.result(5000, { InstructionError: [1, "InvalidArgument"] }), f.identity),
    ).toMatchObject({ state: "failed", feeLamports: "5000" });
    for (const fee of [undefined, null, -1, 1.5, "5000", Number.MAX_SAFE_INTEGER + 1])
      expect(parseReceiptFee({ ...f.result(), meta: { fee, err: null } }, f.identity).state).toBe(
        "invalid",
      );
    expect(parseReceiptFee(null, f.identity)).toEqual({
      state: "missing",
      reason: "transaction_not_finalized",
    });
    expect(parseReceiptFee({ ...f.result(), meta: null }, f.identity).state).toBe("invalid");
    expect(parseReceiptFee(f.result(), { ...f.identity, tx_hash: "wrong" }).state).toBe("invalid");
    expect(
      parseReceiptFee(f.result(), { ...f.identity, wallet: receiptFixture().wallet }).state,
    ).toBe("invalid");
    expect(
      parseReceiptFee(f.result(), { ...f.identity, signature: receiptFixture().signature }).state,
    ).toBe("invalid");
    const damaged = Buffer.from(f.wire, "base64");
    damaged[1] = (damaged[1] ?? 0) ^ 1;
    const signature = damaged.subarray(1, 65).toString("base64url");
    expect(
      parseReceiptFee(
        { ...f.result(), transaction: [damaged.toString("base64"), "base64"] },
        { ...f.identity, signature },
      ),
    ).toEqual({ state: "invalid", reason: "signature_invalid" });
  });

  it("requests finalized base64 receipts and treats all provider failures as unknown", async () => {
    const f = receiptFixture();
    let body: Record<string, unknown> = {};
    const rpc = jsonRpcReceiptFees({
      endpoint: "http://127.0.0.1:1",
      provider: "fixture",
      fetch: async (_url, request) => {
        body = JSON.parse(String(request?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: f.result() }));
      },
    });
    expect((await rpc.getTransaction(f.identity)).state).toBe("confirmed");
    expect(body["method"]).toBe("getTransaction");
    expect(body["params"]).toEqual([
      expect.any(String),
      { encoding: "base64", commitment: "finalized", maxSupportedTransactionVersion: 0 },
    ]);
    for (const response of [
      new Response("bad", { status: 429 }),
      new Response("not-json"),
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603 } })),
    ]) {
      const failed = jsonRpcReceiptFees({
        endpoint: "http://127.0.0.1:1",
        provider: "fixture",
        fetch: async () => response,
      });
      expect((await failed.getTransaction(f.identity)).state).toBe("provider_error");
    }
  });
});
