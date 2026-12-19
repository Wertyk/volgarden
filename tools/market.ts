import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { address } from "@solana/kit";
import { createClients, createConfig, SolanaGameActions, signerFromBytes } from "@volgarden/solana";
import { commands, runCommand } from "./market-commands";

async function loadAdmin(dir: string) {
  try {
    const raw: unknown = JSON.parse(await readFile(join(dir, "keeper.json"), "utf8"));
    return await signerFromBytes(raw);
  } catch {
    throw Error("Cannot load keeper.json from KEYS_DIR");
  }
}
async function main() {
  const command = commands.find((c) => c === process.argv[2]);
  if (!command || process.argv.length !== 3)
    throw Error(`Usage: pnpm market <${commands.join("|")}>`);
  const env = process.env;
  if (!env.KEYS_DIR) throw Error("Set KEYS_DIR");
  const admin = await loadAdmin(env.KEYS_DIR);
  const c = await createConfig({
    admin: admin.address,
    feed: address(env.FEED ?? "ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu"),
    program: env.PROGRAM ? address(env.PROGRAM) : undefined,
    baseRpc: env.BASE_RPC,
    baseWs: env.BASE_WS,
    rollupRpc: env.ER_RPC,
    rollupWs: env.ER_WS,
  });
  const clients = createClients(c);
  const actions = new SolanaGameActions(c, clients, { admin, sponsor: admin });
  const report = await runCommand(command, { c, clients, actions, admin, env });
  console.log(
    JSON.stringify(
      { market: c.market, command, ...report },
      (_, v) => (typeof v === "bigint" ? v.toString() : v),
      2,
    ),
  );
  if ("difference" in report && report.difference !== 0n) process.exitCode = 1;
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Market command failed");
  process.exitCode = 1;
});
