import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { parseEnvelope, resolveAccountKeys, type LookupTableResolver } from "./envelope.js";
import { reviewSwapMessage } from "./swapReview.js";

interface Fixture {
  name: string;
  signature: string;
  slot: number;
  messageBase64: string;
  alts: { address: string; owner: string; dataBase64: string }[];
}

function load(name: string): { bytes: Uint8Array; resolver: LookupTableResolver; slot: number } {
  const fixture = JSON.parse(
    readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"),
  ) as Fixture;
  const tables = new Map(
    fixture.alts.map((alt) => [
      alt.address,
      { owner: alt.owner, data: Buffer.from(alt.dataBase64, "base64") },
    ]),
  );
  return {
    bytes: Buffer.from(fixture.messageBase64, "base64"),
    slot: fixture.slot,
    resolver: { load: (address) => Promise.resolve(tables.get(address) ?? null) },
  };
}

const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const PUMP_ROUTER = "6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB";
const PUMP_AMM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const JUPITER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

describe("captured Jupiter swaps", () => {
  it.each(["pump-buy-v0", "pump-sell-v0", "postgrad-buy-v0", "postgrad-sell-v0"])(
    "decodes %s and binds the wallet-owned destination",
    async (name) => {
      const fixture = load(name);
      const reviewed = await reviewSwapMessage(fixture.bytes, fixture.resolver, fixture.slot);
      expect(reviewed.ok, JSON.stringify(reviewed)).toBe(true);
      if (!reviewed.ok) return;
      expect(reviewed.terms.altPins.length).toBeGreaterThan(0);
      expect(reviewed.terms.inAmount).toBeGreaterThan(0);
      expect(reviewed.terms.minOut).toBeGreaterThan(0);
      expect(reviewed.terms.destination.length).toBeGreaterThan(30);
      expect(reviewed.terms.programs).toContain("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
      const parsed = parseEnvelope(fixture.bytes);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const keys = await resolveAccountKeys(parsed.envelope, fixture.resolver, fixture.slot);
      expect(keys.ok).toBe(true);
      if (!keys.ok) return;
      const outer = parsed.envelope.instructions.map(
        (instruction) => keys.keys[instruction.programIndex],
      );
      expect(keys.keys).not.toContain(PUMP_ROUTER);
      expect(outer).not.toContain(PUMP_ROUTER);
      expect(outer).toContain(JUPITER);
      if (name.startsWith("pump-")) {
        expect(reviewed.terms.amms).toContain(PUMP);
        expect(outer).not.toContain(PUMP);
      }
      if (name.startsWith("postgrad-")) expect(reviewed.terms.amms).toContain(PUMP_AMM);
      const sell = name.includes("sell");
      if (sell)
        expect(reviewed.terms.outputMint).toBe("So11111111111111111111111111111111111111112");
      else expect(reviewed.terms.inputMint).toBe("So11111111111111111111111111111111111111112");
    },
  );

  it("fails closed when an address lookup table cannot be fetched", async () => {
    const fixture = load("pump-buy-v0");
    const reviewed = await reviewSwapMessage(
      fixture.bytes,
      { load: () => Promise.resolve(null) },
      fixture.slot,
    );
    expect(reviewed).toEqual({ ok: false, reason: "address_lookup_unresolved" });
  });

  it("pins the lookup table and a changed table no longer matches", async () => {
    const fixture = load("pump-buy-v0");
    const original = await reviewSwapMessage(fixture.bytes, fixture.resolver, fixture.slot);
    const changed = await reviewSwapMessage(
      fixture.bytes,
      {
        load: async (address) => {
          const table = await fixture.resolver.load(address);
          if (!table) return null;
          const data = new Uint8Array(table.data);
          const last = data.length - 1;
          const byte = data[last] ?? 0;
          data[last] = byte ^ 0xff;
          return { owner: table.owner, data };
        },
      },
      fixture.slot,
    );
    expect(original.ok).toBe(true);
    expect(changed.ok).toBe(true);
    if (!original.ok || !changed.ok) return;
    expect(changed.terms.altPins).not.toEqual(original.terms.altPins);
  });

  it("rejects a mutated destination account", async () => {
    const fixture = load("postgrad-sell-v0");
    const bytes = new Uint8Array(fixture.bytes);
    bytes[bytes.length - 40] = (bytes[bytes.length - 40] ?? 0) ^ 0x01;
    const reviewed = await reviewSwapMessage(bytes, fixture.resolver, fixture.slot);
    expect(reviewed.ok).toBe(false);
  });
});
