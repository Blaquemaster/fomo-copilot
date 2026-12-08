import {
  assertCredentialBoundary,
  assertServiceDatabaseRole,
  createPool,
  createPostgresAuthorizationStore,
  jsonRpcFeeFunding,
  rpcLookupResolver,
  serviceExposureConfig,
  startAuthorizer,
} from "@fomo/core";

const token = process.env["AUTHORIZER_TOKEN"] ?? "";
assertCredentialBoundary("authorizer", process.env);
const databaseUrl = process.env["DATABASE_URL"];
if (!token || !databaseUrl) {
  process.stderr.write("authorizer refused: AUTHORIZER_TOKEN and DATABASE_URL are required\n");
  process.exit(1);
}

const pool = createPool(databaseUrl);
await assertServiceDatabaseRole(pool, "authorizer");
const exposure = serviceExposureConfig();
if (!exposure.account) {
  process.stderr.write("authorizer refused: SIGNER_PUBLIC_KEY (the trading account) is required\n");
  process.exit(1);
}
const feeRpcUrl = process.env["SOLANA_RPC_URL"];
const server = await startAuthorizer({
  port: 8791,
  token,
  store: createPostgresAuthorizationStore(pool, exposure),
  resolver: rpcLookupResolver(feeRpcUrl),
  feeFunding: feeRpcUrl
    ? jsonRpcFeeFunding({ endpoint: feeRpcUrl })
    : { getBalanceLamports: () => Promise.resolve(null), getBalance: () => Promise.resolve(null) },
});
process.stdout.write(`authorizer listening ${server.url}\n`);
await new Promise<void>((resolve) => {
  process.once("SIGINT", () => resolve());
  process.once("SIGTERM", () => resolve());
});
await server.close();
await pool.end();
