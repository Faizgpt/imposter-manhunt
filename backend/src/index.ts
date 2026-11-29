import { existsSync } from "node:fs";
import { loadConfig } from "./config/env.js";
import { startBackendEntrypoint } from "./backend-entrypoint.js";

if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

startBackendEntrypoint(loadConfig());
