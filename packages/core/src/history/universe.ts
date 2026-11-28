export const UNIVERSE_CAP = 300;

/** Protected mints stay. The rest fill up to the cap, evicting the oldest unprotected mint. */
export function monitoredUniverse(input: {
  recent: readonly string[];
  protectedMints: readonly string[];
}): string[] {
  let universe: string[] = [];
  const protect = [...input.protectedMints];
  for (const mint of protect) {
    universe = admitMint({ universe, mint, protectedMints: protect }).universe;
  }
  for (const mint of input.recent) {
    universe = admitMint({ universe, mint, protectedMints: protect }).universe;
  }
  return universe;
}

/** Evict the oldest mint that is not an open position or an experiment observation. */
export function admitMint(input: {
  universe: readonly string[];
  mint: string;
  protectedMints: readonly string[];
}): { universe: string[]; evicted: string | null; admitted: boolean } {
  if (input.universe.includes(input.mint)) {
    return { universe: [...input.universe], evicted: null, admitted: true };
  }
  if (input.universe.length < UNIVERSE_CAP) {
    return { universe: [...input.universe, input.mint], evicted: null, admitted: true };
  }
  const kept = new Set(input.protectedMints);
  const evict = input.universe.find((mint) => !kept.has(mint));
  if (evict === undefined) return { universe: [...input.universe], evicted: null, admitted: false };
  return {
    universe: [...input.universe.filter((mint) => mint !== evict), input.mint],
    evicted: evict,
    admitted: true,
  };
}
