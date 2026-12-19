import { z } from "zod";
import { C } from "../config";
import { cacheKey } from "../inventory";
import { db, redis } from "../db";
import { claim, message, observe, failedBeforeSend } from "./deposits";
import {
  claimWithdrawal,
  withdrawalMessage,
  observeWithdrawal,
  withdrawalFailed,
} from "./withdrawals";
import {
  active,
  matches,
  exactAssets,
  type Direction,
  type RustItem,
} from "./offers";
import {
  TradeManager,
  steamCall,
  type Manager,
  type Confirmer,
  type Draft,
  type Offer,
  type ExchangeItem,
} from "./steam";
const states = TradeManager.ETradeOfferState;

async function available(manager: Manager, ids: string[]) {
  const items = await steamCall<(RustItem & { tradable: boolean })[]>((done) =>
    manager.getInventoryContents(252490, 2, true, done),
  );
  const selected = items.filter(
    (i) => i.tradable === true && ids.includes(i.assetid),
  );
  return exactAssets(selected, ids);
}
export async function dispatch(
  manager: Manager,
  kind: Direction = "deposit",
  ready = () => true,
) {
  const outgoing = kind === "withdrawal";
  const job = outgoing ? await claimWithdrawal() : await claim();
  if (!job) return;
  const table = outgoing ? "withdrawals" : "deposits";
  let draft: Draft;
  try {
    if (Date.now() - job.created.valueOf() > 120000 || !ready())
      throw Error("Stale queue");
    const ids = job.assets.map((i) => i.assetid);
    if (outgoing && !(await available(manager, ids)))
      throw Error("Skin unavailable");
    draft = manager.createOffer(job.url);
    const count = outgoing
      ? draft.addMyItems(job.assets)
      : draft.addTheirItems(job.assets);
    if (
      count !== ids.length ||
      !matches(draft, kind, job.steamid64, ids) ||
      !ready()
    )
      throw Error("Invalid offer");
    draft.setMessage(outgoing ? withdrawalMessage(job.id) : message(job.id));
  } catch {
    await (outgoing ? withdrawalFailed : failedBeforeSend)(job.id);
    return;
  }
  try {
    const result = await steamCall<string>((done) => draft.send(done));
    if (!draft.id || !["pending", "sent"].includes(result))
      throw Error("Send uncertain");
    await db.query(
      `UPDATE ${table} SET status=$2,offer_id=$3,updated=now() WHERE id=$1 AND status='sending'`,
      [job.id, result === "pending" ? "confirmation" : "sent", draft.id],
    );
  } catch {
    // A timeout may follow a successful Steam POST. Reconcile by UUID, never retry a send.
    await db.query(
      `UPDATE ${table} SET status='review',updated=now() WHERE id=$1 AND status='sending'`,
      [job.id],
    );
    console.error("Trade send requires reconciliation", job.id);
  }
}

async function exchange(offer: Offer) {
  const result = await steamCall<{
    status: number;
    received: ExchangeItem[];
    given: ExchangeItem[];
  }>((done) =>
    offer.getExchangeDetails!((err, status, _start, received, given) =>
      done(err, { status, received, given }),
    ),
  );
  const { received, given, status } = result;
  if (
    status !== TradeManager.ETradeStatus.Complete ||
    given.length ||
    !exactAssets(
      received,
      offer.itemsToReceive.map((i) => i.assetid),
    )
  )
    return;
  const assigned = new Map<string, string>();
  for (const item of received) {
    if (
      typeof item.new_assetid !== "string" ||
      !/^[1-9]\d{0,19}$/.test(item.new_assetid) ||
      (item.new_contextid !== undefined && String(item.new_contextid) !== "2")
    )
      return;
    assigned.set(item.assetid, item.new_assetid);
  }
  if (new Set(assigned.values()).size === assigned.size) return assigned;
}

export async function handle(offer: Offer): Promise<boolean> {
  const posted = await settleOffer(offer);
  // A transfer makes any previous Steam snapshot stale. Normal lookups retain their TTL.
  if (posted && !C.BOT_MOCK_MODE) {
    await redis
      .del(cacheKey(offer.partner.getSteamID64()))
      .catch(() => console.error("Inventory invalidation deferred"));
  }
  return posted;
}

async function settleOffer(offer: Offer): Promise<boolean> {
  if (!offer.isOurOffer || !offer.id) return false;
  if (offer.itemsToGive.length)
    return observeWithdrawal(offer, states.Accepted);
  if (
    offer.state !== states.Accepted ||
    (C.BOT_MOCK_MODE && !offer.getExchangeDetails)
  )
    return observe(offer, states.Accepted);
  if (!offer.getExchangeDetails) return false;
  // Avoid network requests for unrelated, completed or mismatched offers.
  const ref = z
    .uuid()
    .safeParse(offer.message?.match(/^Rustyball deposit ([\da-f-]{36})$/)?.[1]);
  const found = await db.query(
    `SELECT d.id,d.steamid64,d.status,array_agg(i.assetid) ids FROM deposits d
 JOIN deposit_items i ON i.deposit_id=d.id AND i.reserved
 WHERE (d.offer_id=$1 OR (d.offer_id IS NULL AND d.id=$2))
 AND (d.status=ANY($3) OR (d.status='accepted' AND i.bot_assetid IS NULL)) GROUP BY d.id`,
    [offer.id, ref.success ? ref.data : null, active],
  );
  const d = found.rows[0];
  if (found.rowCount !== 1 || !matches(offer, "deposit", d.steamid64, d.ids))
    return false;
  const mapping = await exchange(offer);
  if (!mapping) return false; // Poll reconciliation retries once the exchange is complete.
  if (d.status === "accepted") {
    // An older installation already credited this deposit. Only recover custody IDs.
    await db.query(
      `UPDATE deposit_items i SET bot_assetid=m.new_id FROM unnest($2::text[], $3::text[]) m(old_id,new_id)
    WHERE i.deposit_id=$1 AND i.reserved AND i.assetid=m.old_id AND i.bot_assetid IS NULL`,
      [d.id, [...mapping.keys()], [...mapping.values()]],
    );
    return false;
  }
  return observe(offer, states.Accepted, mapping);
}

// Never run a blanket mobile confirmation loop. Fetch the exact outbound offer
// again, independently of event data and the UUID message used for recovery.
export async function confirm(
  manager: Manager,
  community: Confirmer,
  secret: string,
  id: string,
  ready = () => true,
) {
  const offer = await steamCall<Offer>((done) => manager.getOffer(id, done));
  if (!offer?.isOurOffer || offer.id !== id || !ready()) return false;
  if (offer.state !== states.CreatedNeedsConfirmation) {
    await handle(offer);
    return false;
  }
  const found = await db.query(
    `SELECT t.kind,t.steamid64,
   CASE WHEN t.kind='withdrawal' THEN ARRAY(SELECT bot_assetid FROM withdrawal_items WHERE withdrawal_id=t.id AND reserved)
   ELSE ARRAY(SELECT assetid FROM deposit_items WHERE deposit_id=t.id AND reserved) END AS ids
   FROM trade_history t WHERE t.status='confirmation' AND t.offer_id=$1`,
    [id],
  );
  const t = found.rows[0];
  if (
    found.rowCount !== 1 ||
    !matches(offer, t.kind, t.steamid64, t.ids) ||
    !ready()
  )
    return false;
  await steamCall<void>((done) =>
    community.acceptConfirmationForObject(secret, id, done),
  );
  return true;
}

export async function declineIncoming(offer: Offer) {
  if (
    offer.isOurOffer !== false ||
    offer.state !== states.Active ||
    !offer.id ||
    !offer.decline
  )
    return;
  // All legitimate offers, including deposits, originate on this bot.
  if (await redis.set("decline:" + offer.id, "1", "EX", 30, "NX"))
    await steamCall<void>((done) => offer.decline!(done));
}
