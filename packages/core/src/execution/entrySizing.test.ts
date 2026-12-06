import { describe, expect, it } from "vitest";

import { accountFromLabel, TOKEN_PROGRAM } from "./message.js";
import { buildDryRunSwap, reviewSwapMessage } from "./swapReview.js";
import {
  ENTRY_EXTERNAL_CASH_CAP_MICRO_USD,
  PRIMARY_ALLOCATION_MICRO_USD,
  SOL_MINT,
  SWAP_SLIPPAGE_BPS,
  sizeEntryLamports,
  usdcAtomsForLamports,
} from "./entrySizing.js";
import { decodeBase58 } from "../ingest/base58.js";

describe("entry sizing", () => {
  it("uses the worked example: 200 USDC/SOL and a 0.02 cap is 99,900,000 lamports", () => {
    const sized = sizeEntryLamports({ usdcAtomsOut: 200_000_000n });
    expect(sized).toBe(99_900_000n);
    expect(
      sizeEntryLamports({
        allocationMicroUsd: PRIMARY_ALLOCATION_MICRO_USD,
        feeCapMicroUsd: ENTRY_EXTERNAL_CASH_CAP_MICRO_USD,
        usdcAtomsOut: "200000000",
      }),
    ).toBe(99_900_000n);
  });

  it("floors a price that does not divide the allocation", () => {
    const even = sizeEntryLamports({ usdcAtomsOut: 150_000_000n });
    const odd = sizeEntryLamports({ usdcAtomsOut: 150_000_001n });
    expect(even).toBe(133_200_000n);
    expect(odd).not.toBeNull();
    expect(odd! < even!).toBe(true);
  });

  it("refuses a missing price, a zero output, and a cap that consumes the allocation", () => {
    expect(sizeEntryLamports({ usdcAtomsOut: 0 })).toBeNull();
    expect(sizeEntryLamports({ usdcAtomsOut: -1 })).toBeNull();
    expect(
      sizeEntryLamports({
        allocationMicroUsd: 20_000,
        feeCapMicroUsd: 20_000,
        usdcAtomsOut: 200_000_000n,
      }),
    ).toBeNull();
  });

  it("puts the sized lamports into the signed message input", async () => {
    const lamports = sizeEntryLamports({ usdcAtomsOut: 200_000_000n });
    expect(lamports).toBe(99_900_000n);
    const wallet = accountFromLabel("sizing-wallet");
    const mint = accountFromLabel("sizing-mint");
    const tokenProgram = decodeBase58(TOKEN_PROGRAM);
    const message = buildDryRunSwap({
      wallet,
      inputMint: decodeBase58(SOL_MINT),
      outputMint: mint,
      inputTokenProgram: tokenProgram,
      outputTokenProgram: tokenProgram,
      inAmount: Number(lamports),
      quotedOut: 1_000,
      slippageBps: SWAP_SLIPPAGE_BPS,
      side: "buy",
    });
    const reviewed = await reviewSwapMessage(message, { load: () => Promise.resolve(null) }, 0);
    expect(reviewed.ok).toBe(true);
    if (!reviewed.ok) return;
    expect(reviewed.terms.inAmount).toBe(99_900_000);
    expect(reviewed.terms.inAmount).not.toBe(1_000_000);
  });

  it("keeps lamports distinct from the USDC atom count", () => {
    const atoms = usdcAtomsForLamports(1_000_000);
    expect(atoms).toBe(19_980_000_000n);
    expect(sizeEntryLamports({ usdcAtomsOut: atoms! })).toBe(1_000_000n);
    expect(atoms).not.toBe(1_000_000n);
  });
});
