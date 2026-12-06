import { describe, expect, it } from "vitest";

import { bindEntryQuotes, type EntryQuoteRows } from "./authorizer.js";
import { sizeEntryLamports } from "./entrySizing.js";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NOW = 1_800_000_000_000;

function rows(
  solUsdcAtoms: string,
  overrides: Partial<{
    order: Partial<EntryQuoteRows["order"]>;
    reference: Partial<NonNullable<EntryQuoteRows["reference"]>> | null;
  }> = {},
): EntryQuoteRows {
  const lamports = sizeEntryLamports({ usdcAtomsOut: solUsdcAtoms }) ?? 0n;
  return {
    now: NOW,
    order: {
      id: "order-1",
      inputMint: SOL,
      outputMint: "Mint",
      inAmount: lamports.toString(),
      outAmount: "123456789",
      requestAt: NOW - 1_000,
      responseAt: NOW - 900,
      expiresAt: null,
      recordedByExecutor: false,
      usedByOtherIntent: false,
      ...overrides.order,
    },
    reference:
      overrides.reference === null
        ? null
        : {
            id: "ref-1",
            kind: "reference",
            inputMint: SOL,
            outputMint: USDC,
            inAmount: "1000000000",
            outAmount: solUsdcAtoms,
            requestAt: NOW - 1_200,
            responseAt: NOW - 1_100,
            expiresAt: null,
            recordedByExecutor: false,
            ...overrides.reference,
          },
  };
}

describe("entry quote binding", () => {
  it("sizes signed lamports from the bound reference across SOL prices, with integer rounding", () => {
    for (const [atoms, lamports] of [
      ["150000000", 133_200_000],
      ["200000000", 99_900_000],
      ["237123456", 84_259_905],
      ["19980000000", 1_000_000],
    ] as const) {
      const bound = bindEntryQuotes(rows(atoms), "Mint");
      expect(bound).toEqual({
        ok: true,
        lamports,
        minOutFloor: Math.floor((123_456_789 * 9_900) / 10_000),
        referenceId: "ref-1",
        orderId: "order-1",
      });
    }
  });

  it("refuses stale, expired, wrong-mint, wrong-currency, executor-written, skewed, reused and resized quotes", () => {
    const cases: Array<[EntryQuoteRows | null, string]> = [
      [null, "order_quote_missing"],
      [rows("200000000", { reference: null }), "reference_quote_missing"],
      [rows("200000000", { reference: { requestAt: NOW - 15_001 } }), "reference_stale"],
      [rows("200000000", { order: { requestAt: NOW - 15_001 } }), "order_stale"],
      [rows("200000000", { order: { expiresAt: NOW } }), "quote_expired"],
      [rows("200000000", { order: { outputMint: "Other" } }), "order_wrong_mint"],
      [rows("200000000", { reference: { outputMint: "NotUsdc" } }), "reference_wrong_currency"],
      [rows("200000000", { reference: { inAmount: "500000000" } }), "reference_wrong_currency"],
      [rows("200000000", { order: { recordedByExecutor: true } }), "executor_supplied_quote"],
      [rows("200000000", { reference: { recordedByExecutor: true } }), "executor_supplied_quote"],
      [rows("200000000", { order: { responseAt: NOW - 1_100 + 5_001 } }), "quote_skew"],
      [rows("200000000", { order: { responseAt: NOW + 5_001 } }), "order_stale"],
      [rows("200000000", { order: { responseAt: NOW - 6_200 } }), "quote_skew"],
      [rows("200000000", { order: { usedByOtherIntent: true } }), "quote_reused"],
      [rows("200000000", { order: { inAmount: "100000000" } }), "order_size_mismatch"],
    ];
    for (const [input, reason] of cases) {
      expect(bindEntryQuotes(input, "Mint")).toEqual({ ok: false, reason });
    }
  });
});
