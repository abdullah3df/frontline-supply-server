/**
 * FRONTLINE: SUPPLY — online server entry point.
 *
 *   npm run build:server   # tsc → dist/server
 *   npm run start:server   # node dist/server/server/index.js
 *
 * Configuration is by environment only:
 *   PORT              listen port            (default 8787)
 *   HOST              bind address           (default: all interfaces)
 *   FS_ACCOUNTS_FILE  account JSON file      (default ./data/accounts.json)
 *   FS_STATS_FILE     player-counters file   (default stats.json beside
 *                                            the accounts file)
 *   GOOGLE_CLIENT_ID  OAuth client id        (default: built-in, google.ts)
 */
import { createFrontlineServer } from "./server.js";

const port = Number.parseInt(process.env["PORT"] ?? "8787", 10);
const host = process.env["HOST"] || undefined;
const accountsFile = process.env["FS_ACCOUNTS_FILE"] ?? "./data/accounts.json";
const statsFile = process.env["FS_STATS_FILE"];

const googleClientId = process.env["GOOGLE_CLIENT_ID"];
const server = createFrontlineServer({
  accountsFile,
  ...(statsFile ? { statsFile } : {}),
  ...(googleClientId ? { googleClientId } : {}),
});
const bound = await server.listen(Number.isFinite(port) ? port : 8787, host);
console.log(`FRONTLINE: SUPPLY server listening on port ${bound}`);
console.log(`Accounts file: ${accountsFile}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void server.close().then(() => process.exit(0));
  });
}
