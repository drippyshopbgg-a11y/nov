import { readFile } from "node:fs/promises";
import { check, close, tx } from "./db";
import { recordCoinflip } from "./coinflips";
try {
  const games: unknown = JSON.parse(await readFile(process.argv[2], "utf8"));
  if (!Array.isArray(games)) throw Error();
  await check();
  const changed = await tx(async (q) => {
    let n = 0;
    for (const g of games) if (await recordCoinflip(q, g)) n++;
    return n;
  });
  console.log(
    "Imported",
    changed,
    "coinflips. Skipped",
    games.length - changed,
    "unchanged or conflicting records.",
  );
} catch {
  console.error(
    "Import failed. Check the trusted game export and database configuration. No changes committed.",
  );
  process.exitCode = 1;
} finally {
  await close();
}
