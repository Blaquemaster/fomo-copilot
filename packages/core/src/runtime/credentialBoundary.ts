import type pg from "pg";

export function assertCredentialBoundary(
  service: "executor" | "authorizer" | "signer" | "outcomes",
  env: Record<string, string | undefined>,
): void {
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    const foreignDatabase =
      name === "POSTGRES_PASSWORD" ||
      name === "INGEST_ROLE_PASSWORD" ||
      /^(INGEST|EXECUTOR|AUTHORIZER|RECEIPT|REPORT|SCREEN)_DATABASE_URL$/.test(name);
    const keyMaterial = /^(SIGNER_SEED|SIGNING_KEY|WALLET_PRIVATE_KEY|SOLANA_PRIVATE_KEY)$/.test(
      name,
    );
    if (
      foreignDatabase ||
      keyMaterial ||
      (service === "signer" && name === "DATABASE_URL") ||
      (service === "authorizer" && name === "SIGNER_TOKEN") ||
      (service === "outcomes" &&
        ["SIGNER_TOKEN", "AUTHORIZER_TOKEN", "TELEGRAM_BOT_TOKEN"].includes(name))
    ) {
      throw new Error(`${service} refused: unrelated credentials present`);
    }
  }
}

export async function assertServiceDatabaseRole(
  pool: pg.Pool,
  service: "executor" | "authorizer" | "outcomes",
): Promise<void> {
  const result = await pool.query<{
    login: string;
    active: string;
    privileged: boolean;
    worker: boolean;
  }>(`select session_user as login, current_user as active,
      (u.rolsuper or u.rolcreatedb or u.rolcreaterole or not u.rolcanlogin) as privileged,
      exists(select 1 from pg_catalog.pg_auth_members m
        join pg_catalog.pg_roles g on g.oid=m.roleid
        where m.member=u.oid and g.rolname='fomo_exec' and m.inherit_option and not m.set_option) as worker
    from pg_catalog.pg_roles u where u.rolname=session_user`);
  const row = result.rows[0];
  if (
    !row ||
    row.privileged ||
    row.login !== row.active ||
    (service === "authorizer"
      ? row.login !== "fomo_auth"
      : service === "outcomes"
        ? row.login !== "fomo_screen"
        : !row.worker || row.login === "fomo_exec")
  ) {
    throw new Error(`${service} refused: database role`);
  }
}
