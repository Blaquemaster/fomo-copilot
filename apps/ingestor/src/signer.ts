import { startTestSigner } from "@fomo/core";

if (process.env["SIGNER_MODE"] !== "test") {
  process.stderr.write("signer refused: SIGNER_MODE must be test\n");
  process.exit(1);
}
const server = await startTestSigner(8790);
process.stdout.write(`signer listening ${server.url} submit=false\n`);
await new Promise<void>((resolve) => {
  process.once("SIGINT", () => resolve());
  process.once("SIGTERM", () => resolve());
});
await server.close();
