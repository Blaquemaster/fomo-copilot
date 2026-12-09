import type pg from "pg";

// Internal collection ceilings. These are not a claim about the provider's paid/free quota.
export const OUTCOME_QUOTE_CEILINGS = { perMinute: 24, perDay: 2_000 } as const;

export function outcomeQuoteLimits(env: Record<string, string | undefined>): {
  perMinute: number;
  perDay: number;
} {
  function read(name: string, ceiling: number): number {
    const value = env[name] ?? String(ceiling);
    if (!/^(0|[1-9][0-9]*)$/.test(value) || Number(value) > ceiling)
      throw new Error(`invalid ${name}`);
    return Number(value);
  }
  return {
    perMinute: read("OUTCOMES_QUOTES_PER_MINUTE", OUTCOME_QUOTE_CEILINGS.perMinute),
    perDay: read("OUTCOMES_QUOTES_PER_DAY", OUTCOME_QUOTE_CEILINGS.perDay),
  };
}

export interface OutcomeQuoteAllowance {
  allowed: boolean;
  reason: "daily_limit" | "minute_limit" | "configuration_changed" | null;
  used: number;
  remaining: number;
  retryAt: Date | null;
}

export async function reserveOutcomeQuote(
  pool: pg.Pool,
  limits: { perMinute: number; perDay: number },
): Promise<OutcomeQuoteAllowance> {
  const result = await pool.query<{
    allowed: boolean;
    reason: OutcomeQuoteAllowance["reason"];
    used: number;
    remaining: number;
    retry_at: Date | null;
  }>("select * from reserve_outcome_quote($1,$2)", [limits.perMinute, limits.perDay]);
  const row = result.rows[0];
  if (!row) throw new Error("outcome quote budget unavailable");
  return {
    allowed: row.allowed,
    reason: row.reason,
    used: row.used,
    remaining: row.remaining,
    retryAt: row.retry_at,
  };
}
