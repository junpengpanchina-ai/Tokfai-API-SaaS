#!/usr/bin/env node
/**
 * Historical API key recovery.
 *
 *   node scripts/api-key-legacy-recovery.mjs
 *     Unit tests only. Does not read or write the database.
 *
 *   node --env-file=apps/dmit-api/.env scripts/api-key-legacy-recovery.mjs --id <uuid>
 *     Dry-run one row. Prints no key material.
 *
 *   TOKFAI_LEGACY_KEY_RECOVERY_CONFIRM=YES node --env-file=apps/dmit-api/.env \
 *     scripts/api-key-legacy-recovery.mjs --id <uuid> --commit
 *     Rewrites hash + ciphertext for that one row after the legacy secret decrypts.
 *
 *   node --env-file=apps/dmit-api/.env scripts/api-key-legacy-recovery.mjs \
 *     --rollback tmp/api-key-recovery/<file>.json --commit
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MTS = join(ROOT, "scripts/api-key-legacy-recovery.mts");
const FAIL = "TOKFAI_API_KEY_LEGACY_RECOVERY_FAIL";

if (!existsSync(MTS)) {
  console.error("missing scripts/api-key-legacy-recovery.mts");
  console.log(FAIL);
  process.exit(1);
}

const loader = join(ROOT, "apps/dmit-api/node_modules/tsx/dist/loader.mjs");
const r = spawnSync(
  process.execPath,
  ["--import", loader, MTS, ...process.argv.slice(2)],
  {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  }
);
process.exit(r.status === null ? 1 : r.status);
