import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("repository guards", () => {
  it("keeps screener and alerter off unless deploy is explicitly enabled", () => {
    const compose = readFileSync(path.join(root, "infra/docker-compose.yml"), "utf8");
    const deploy = readFileSync(path.join(root, ".github/workflows/deploy.yml"), "utf8");
    const screener = compose.split(/^ {2}screener:/m)[1]?.split(/^ {2}[a-z]/m)[0] ?? "";
    const alerter = compose.split(/^ {2}alerter:/m)[1]?.split(/^ {2}[a-z]/m)[0] ?? "";
    expect(screener).toContain('profiles: ["paper"]');
    expect(alerter).toContain('profiles: ["paper"]');
    expect(screener).toContain('restart: "no"');
    expect(alerter).toContain('restart: "no"');
    expect(deploy).toContain("ENABLE_PAPER");
    expect(deploy).toContain('== "true"');
    expect(deploy).toContain("stop screener alerter");
    expect(deploy).toContain("--no-build ingestor");
    expect(deploy).toContain("promote-tested-digest");
    expect(deploy).toContain('return "dry_run"');
    expect(deploy).not.toContain("\n  push:\n");
    expect(deploy).toContain("\n    if: false\n");
    expect(deploy).not.toContain("--profile paper up");
    expect(deploy).not.toContain("up -d --build\n");
  });

  it("gives postgres only its own settings so app env edits do not recreate it", () => {
    const compose = readFileSync(path.join(root, "infra/docker-compose.yml"), "utf8");
    const postgres = compose.split(/^ {2}ingestor:/m)[0] ?? "";
    expect(postgres).toContain("pgdata:/var/lib/postgresql/data");
    expect(postgres).toContain("POSTGRES_USER:");
    expect(postgres).toContain("POSTGRES_PASSWORD:");
    expect(postgres).toContain("POSTGRES_DB:");
    expect(postgres).not.toMatch(/env_file/);
    expect(postgres).not.toMatch(/HELIUS|TELEGRAM|BACKFILL/);
  });

  it("publishes no host ports and does not bind 0.0.0.0", () => {
    const compose = readFileSync(path.join(root, "infra/docker-compose.yml"), "utf8");
    const rootCompose = readFileSync(path.join(root, "compose.yaml"), "utf8");
    expect(compose).not.toMatch(/^\s*ports\s*:/m);
    expect(compose).not.toContain("0.0.0.0");
    expect(compose).not.toMatch(/transactionSubscribe/);
    const ingestor = compose.split(/^ {2}ingestor:/m)[1]?.split(/^ {2}[a-z]/m)[0] ?? "";
    expect(ingestor).not.toContain("passMain.js");
    expect(ingestor).not.toContain("profiles:");
    expect(ingestor).toContain('INGESTOR_SKIP_MIGRATE: "true"');
    expect(ingestor).toContain("POSTGRES_USER: fomo_ingest");
    const migrate = compose.split(/^ {2}migrate:/m)[1]?.split(/^ {2}[a-z]/m)[0] ?? "";
    expect(migrate).toContain('profiles: ["migrate"]');
    expect(migrate).toContain('restart: "no"');
    expect(migrate).toContain('command: ["node", "apps/ingestor/dist/migrate.js"]');
    const roles = readFileSync(path.join(root, "infra/sql/fomo-product-roles.sql"), "utf8");
    const gates = readFileSync(path.join(root, "scripts/ci-compose-gates.sh"), "utf8");
    expect(roles).toContain("minute_aggregate, social_observation, raw_market_evidence");
    expect(roles).toContain("pump_coin, pump_trade, pump_coin_stats");
    expect(roles).toContain("creator_launch, creator_holding, creator_sale, creator_relationship");
    expect(gates).toContain("infra/sql/fomo-product-roles.sql");
    expect(gates).not.toContain("create role fomo_ingest");
    const deploy = readFileSync(path.join(root, ".github/workflows/deploy.yml"), "utf8");
    expect(deploy).toContain('line("INGESTOR_SKIP_MIGRATE", "true")');
    expect(deploy).toContain("fomo_ingest");
    expect(deploy).toContain('user = "fomo"');
    for (const name of [
      "executor",
      "authorizer",
      "signer",
      "reconcile",
      "history",
      "social",
      "creator",
      "wallet-job",
      "evaluate",
      "dashboard",
    ]) {
      const block =
        compose.split(new RegExp(`^ {2}${name}:`, "m"))[1]?.split(/^ {2}[a-z]/m)[0] ?? "";
      expect(block, name).toContain('profiles: ["completion"]');
      expect(block, name).not.toContain('restart: "always"');
      expect(block, name).not.toContain("0.0.0.0");
    }
    expect(compose).toContain('command: ["node", "apps/ingestor/dist/serviceLoop.js", "executor"]');
    expect(compose).toContain('command: ["node", "apps/dashboard/dist/main.js"]');
    expect(compose).toContain('network_mode: "service:executor"');
    expect(compose).not.toContain("passMain.js");
    expect(rootCompose).not.toMatch(/^\s*ports\s*:/m);
  });

  it("gitignores .env and the example file has no token-shaped secret", () => {
    const gitignore = readFileSync(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).toMatch(/^\.env$/m);
    const example = readFileSync(path.join(root, ".env.example"), "utf8");
    expect(example).not.toMatch(/\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/);
    expect(example).toContain("TELEGRAM_BOT_TOKEN=");
    expect(example).toContain("TELEGRAM_ADMIN_CHAT_ID=0");
  });

  it("pins dependency versions without ranges", () => {
    for (const file of packageJsonFiles(root)) {
      const manifest = JSON.parse(readFileSync(file, "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      for (const section of [manifest.dependencies, manifest.devDependencies]) {
        if (section === undefined) continue;
        for (const [name, version] of Object.entries(section)) {
          expect(version, `${file} ${name}`).toMatch(/^\d+\.\d+\.\d+$/);
        }
      }
    }
  });

  it("installs the host healthcheck without committing its URL", () => {
    const script = readFileSync(path.join(root, "infra/fomo-healthcheck.sh"), "utf8");
    const cron = readFileSync(path.join(root, "infra/fomo-healthcheck.cron"), "utf8");
    const bootstrap = readFileSync(path.join(root, "infra/bootstrap-droplet.sh"), "utf8");
    const runbook = readFileSync(path.join(root, "docs/runbook.md"), "utf8");
    expect(script).toContain(". /etc/fomo-healthcheck.env");
    expect(script).toContain('url="$HC_URL/fail"');
    expect(script).not.toMatch(/https?:\/\//);
    expect(cron).toContain("/usr/local/bin/fomo-healthcheck.sh");
    expect(bootstrap).toContain('install -m 0755 "${script_dir}/fomo-healthcheck.sh"');
    expect(bootstrap).toContain("/etc/cron.d/fomo-healthcheck");
    expect(bootstrap).toContain("0600");
    expect(runbook).toContain("root:root");
    for (const file of textFiles(root)) {
      const body = readFileSync(file, "utf8");
      expect(body, file).not.toMatch(/HC_URL\s*=\s*https?:\/\//);
      expect(body, file).not.toMatch(/https?:\/\/\S*healthchecks\.io/i);
    }
  });

  it("keeps decode-failure and backfill tables in the migration", () => {
    const sql = readFileSync(path.join(root, "packages/core/src/db/ingest.ts"), "utf8");
    expect(sql).toContain("create table if not exists decode_failure");
    expect(sql).toContain("create table if not exists ingest_backfill");
    expect(sql).toContain("002_liveness_backfill");
    expect(sql).toContain("003_unrecovered_gap");
    expect(sql).toContain("004_heap_sample");
    expect(sql).toContain("005_backfill_reason");
    expect(sql).toContain("006_frame_hourly");
    expect(sql).toContain("007_event_source");
    expect(sql).toContain("008_recall_audit");
    expect(sql).toContain("009_recall_error");
    expect(sql).toContain("010_pump_coin");
    expect(sql).toContain("011_audit_coverage");
    expect(sql).toContain("012_skip_stale_audits");
    expect(sql).toContain("013_multi_venue");
    expect(sql).toContain("014_launchpad_tags");
    expect(sql).toContain("Pump.fun");
    expect(sql).toContain("BONK.fun");
    expect(sql).toContain("015_bsc_flap");
    expect(sql).toContain("016_bsc_reliability");
    expect(sql).toContain("017_wallet_signal");
    expect(sql).toContain("018_wallet_backfill");
    expect(sql).toContain("019_wallet_balance");
    expect(sql).toContain("020_scoring_version");
    expect(sql).toContain("021_phase_c");
    expect(sql).toContain("create table if not exists phasec_protocol");
    expect(sql).toContain("size_tier");
    expect(sql).toContain("scoring_version");
    expect(sql).toContain("add column if not exists failures integer");
    expect(sql).toContain("add column if not exists last_error text");
    expect(sql).toContain("create table if not exists wallet_early_buy");
    expect(sql).toContain("create table if not exists wallet_backfill_mint");
    expect(sql).toContain("create table if not exists wallet_job");
    expect(sql).toContain("create table if not exists tracked_wallet");
    expect(sql).toContain("create table if not exists wallet_fill");
    expect(sql).toContain("create table if not exists coin_wallet_signal");
    expect(sql).toContain("create table if not exists coin_x_mention");
    expect(sql).toContain("create table if not exists ingest_feature_daily");
    expect(sql).toContain("raw_events_mint_kind_idx");
    expect(sql).toContain("drop trigger if exists fomo_admission_notify on raw_events");
    expect(sql).not.toContain("after insert on raw_events");
    expect(sql).toContain("after insert on phasec_candidate");
    const workflow = readFileSync(path.join(root, ".github/workflows/deploy.yml"), "utf8");
    expect(workflow).toContain("wss://bsc-rpc.publicnode.com");
    expect(workflow).toContain("vars.HELIUS_MONTHLY_CREDITS");
    expect(workflow).toContain("vars.X_MENTION_SOURCE");
    expect(workflow).toContain("vars.WALLET_MAX_WALLETS");
    expect(workflow).toContain("vars.WALLET_BACKFILL_CREDIT_CAP");
    expect(workflow).toContain('bounded("HELIUS_MONTHLY_CREDITS", "10000000"');
    expect(workflow).toContain('pick("X_MENTION_SOURCE", "off"');
    expect(workflow).toContain('bounded("WALLET_BACKFILL_CREDIT_CAP", "600000"');
    expect(workflow).toContain('bounded("WALLET_BACKFILL_RUN_CREDITS", "3300"');
    expect(workflow).toContain('bounded("WALLET_BACKFILL_FAIL_LIMIT", "5"');
    expect(workflow).toContain("vars.WALLET_MIN_ENTRIES");
    expect(workflow).toContain("shrunk_rate()");
    expect(workflow).toContain('or "0.6"');
    expect(workflow).toContain('pick("ALERT_DESTINATION", "test"');
    expect(workflow).toContain('percent("SIZE_TRENCH_PCT", "0.5")');
    expect(workflow).toContain('percent("DAILY_LOSS_CUTOFF_PCT", "3")');
    expect(workflow).toContain('bounded("MAX_CONCURRENT_POSITIONS", "5"');
    expect(workflow).toContain('pick("SECOND_WAVE_SOURCE", "live"');
    expect(workflow).toContain("market_poll()");
    expect(workflow).toContain("TELEGRAM_TEST_CHAT_ID");
    const bsc = readFileSync(path.join(root, "apps/ingestor/src/bsc.ts"), "utf8");
    expect(bsc).not.toContain("gopluslabs");
    expect(bsc).not.toContain("honeypot.is");
    expect(sql).toContain("create table if not exists ingest_asset");
    expect(sql).toContain("primary key (chain, address)");
    expect(sql).toContain("create table if not exists ingest_venue_coverage");
    expect(sql).toContain("create table if not exists ingest_coin");
    expect(sql).toContain("create table if not exists ingest_venue_daily");
    expect(sql).toContain("add column if not exists skipped boolean");
    expect(sql).toContain("add column if not exists coverage_slot bigint");
    expect(sql).toContain("create table if not exists pump_coin");
    expect(sql).toContain("create table if not exists pump_trade");
    expect(sql).toContain("add column if not exists errored boolean");
    expect(sql).toContain("add column if not exists error_reason text");
    expect(sql).toContain("create table if not exists ingest_frame_hourly");
    expect(sql).toContain("create table if not exists ingest_recall_audit");
    expect(sql).toContain("source text not null default 'stream'");
    expect(sql).toContain("add column if not exists reason text");
    expect(sql).toContain("unrecovered boolean");
    expect(sql).toContain("create table if not exists ingest_heap_sample");
    expect(sql).toContain("gap_seconds");
    expect(sql).toContain("events_recovered");
  });

  it("keeps the deploy workflow on strict host key checking", () => {
    const workflow = readFileSync(path.join(root, ".github/workflows/deploy.yml"), "utf8");
    expect(workflow).toContain("StrictHostKeyChecking=yes");
    expect(workflow).not.toContain("StrictHostKeyChecking=no");
    expect(workflow).not.toContain("0.0.0.0");
    for (const name of [
      "DEPLOY_SSH_KEY",
      "DEPLOY_HOST",
      "DEPLOY_USER",
      "DEPLOY_KNOWN_HOSTS",
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_ADMIN_CHAT_ID",
      "HELIUS_API_KEY",
      "POSTGRES_PASSWORD",
    ]) {
      expect(workflow).toContain(name);
    }
  });
});

function textFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
    const full = path.join(directory, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      found.push(...textFiles(full));
      continue;
    }
    if (/\.(ts|js|md|sh|yml|yaml|cron|json|txt)$/.test(entry)) found.push(full);
  }
  return found;
}

function packageJsonFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
    const full = path.join(directory, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      found.push(...packageJsonFiles(full));
    } else if (entry === "package.json") {
      found.push(full);
    }
  }
  return found;
}
