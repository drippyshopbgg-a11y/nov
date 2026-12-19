import { C } from "../config";
import { db } from "../db";
import { claim, message, observe } from "./deposits";
import {
  claimWithdrawal,
  observeWithdrawal,
  withdrawalMessage,
} from "./withdrawals";
import { visibleItems } from "../inventory";
import { exactAssets, rustItem } from "./offers";
export async function mockTick() {
  if (!C.BOT_MOCK_MODE) throw Error("Mock service is disabled");
  for (const outgoing of [false, true]) {
    const job = outgoing ? await claimWithdrawal() : await claim();
    const table = outgoing ? "withdrawals" : "deposits";
    if (job)
      await db.query(
        `UPDATE ${table} SET offer_id='mock-'||id,status='sent',updated=now() WHERE id=$1 AND status='sending'`,
        [job.id],
      );
  }
  const rows = await db.query(
    "SELECT * FROM trade_history WHERE status IN ('sent','sending') AND updated<now()-interval '3 seconds' LIMIT 20",
  );
  for (const d of rows.rows) {
    const outgoing = d.kind === "withdrawal";
    const items = await db.query(
      outgoing
        ? "SELECT bot_assetid AS assetid FROM withdrawal_items WHERE withdrawal_id=$1"
        : "SELECT assetid FROM deposit_items WHERE deposit_id=$1",
      [d.id],
    );
    const assets = items.rows.map((r) => rustItem(r.assetid));
    const observeOffer = outgoing ? observeWithdrawal : observe;
    await observeOffer(
      {
        id: "mock-" + d.id,
        state: 3,
        message: outgoing ? withdrawalMessage(d.id) : message(d.id),
        isOurOffer: true,
        partner: { getSteamID64: () => d.steamid64 },
        itemsToGive: outgoing ? assets : [],
        itemsToReceive: outgoing ? [] : assets,
      },
      3,
    );
  }
}

// The arena owns reservations. This check never credits the trade ledger.
export async function verifyDemoSelection(steamid64: string, ids: string[]) {
  if (!C.BOT_MOCK_MODE) throw Error("Mock service disabled");
  const { items } = await visibleItems(steamid64);
  const selected = items
    .filter((i) => i.tradable && ids.includes(i.assetid))
    .map((i) => rustItem(i.assetid));
  return exactAssets(selected, ids);
}
