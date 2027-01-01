// Runs the Cloudflare edition QA suite (cloudflare/scripts/qa.mjs).
// Env: WARMBLY_URL, WARMBLY_EMAIL, WARMBLY_PASSWORD.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
const here = dirname(fileURLToPath(import.meta.url));
const qa = join(here, "..", "cloudflare", "scripts", "qa.mjs");
const child = spawn(process.execPath, [qa], { stdio: "inherit", env: process.env });
child.on("exit", (code) => process.exit(code ?? 1));
