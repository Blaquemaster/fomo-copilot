import { createHash } from "node:crypto";

import { ExtendedPoint } from "@noble/ed25519";

import { decodeBase58, encodeBase58 } from "../ingest/base58.js";

const MARKER = new TextEncoder().encode("ProgramDerivedAddress");

export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

export function isOnCurve(bytes: Uint8Array): boolean {
  try {
    ExtendedPoint.fromHex(bytes);
    return true;
  } catch {
    return false;
  }
}

export function findProgramAddress(
  seeds: readonly Uint8Array[],
  programId: Uint8Array,
): Uint8Array {
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = createHash("sha256");
    for (const seed of seeds) hash.update(seed);
    hash.update(Uint8Array.of(bump));
    hash.update(programId);
    hash.update(MARKER);
    const out = new Uint8Array(hash.digest());
    if (!isOnCurve(out)) return out;
  }
  throw new Error("program address not found");
}

export function tokenAccountFor(wallet: string, mint: string, tokenProgram: string): string | null {
  const owner = decodeBase58(wallet);
  const mintBytes = decodeBase58(mint);
  const tokenBytes = decodeBase58(tokenProgram);
  const program = decodeBase58(ASSOCIATED_TOKEN_PROGRAM_ID);
  if (
    owner.length !== 32 ||
    mintBytes.length !== 32 ||
    tokenBytes.length !== 32 ||
    program.length !== 32
  ) {
    return null;
  }
  return encodeBase58(findProgramAddress([owner, tokenBytes, mintBytes], program));
}

export function matchingTokenAccount(wallet: string, mint: string, address: string): boolean {
  return (
    tokenAccountFor(wallet, mint, TOKEN_PROGRAM_ID) === address ||
    tokenAccountFor(wallet, mint, TOKEN_2022_PROGRAM_ID) === address
  );
}
