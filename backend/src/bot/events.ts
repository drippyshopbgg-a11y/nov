import { z } from "zod";
import { db } from "../db";
import { active, statusFor } from "./offers";
import { TradeManager, type Offer, type Manager } from "./steam";
import { handle, declineIncoming } from "./transfers";

// TradeOfferManager also supports application metadata. Persist only polling fields.
const entries = z.record(z.string().regex(/^\d+$/), z.number().finite());
const snapshot = z.object({
  offersSince: z.number().finite().optional(),
  sent: entries.optional(),
  received: entries.optional(),
  timestamps: entries.optional(),
});
export async function restorePoll(botId: string) {
  const row = (
    await db.query("SELECT data FROM bot_poll_state WHERE bot_id=$1", [botId])
  ).rows[0];
  return snapshot.parse(row?.data ?? {});
}

async function reconcile(
  sent: Offer[],
  received: Offer[],
  ready: () => boolean,
) {
  // Poll data is a cursor, never a settlement receipt. Recheck unresolved rows
  // even if the manager already recorded the same state before a process crash.
  const open = await db.query(
    `SELECT id,kind,offer_id,status FROM trade_history WHERE status=ANY($1)
 OR (kind='deposit' AND status='accepted' AND EXISTS
 (SELECT 1 FROM deposit_items WHERE deposit_id=trade_history.id AND reserved AND bot_assetid IS NULL))`,
    [active],
  );
  const byId = new Map<string, string>(),
    byMessage = new Map<string, string>();
  for (const t of open.rows) {
    if (t.offer_id) byId.set(t.offer_id, t.status);
    else byMessage.set("Rustyball " + t.kind + " " + t.id, t.status);
  }
  for (const offer of sent) {
    if (!ready()) return;
    const previous = byId.get(offer.id) ?? byMessage.get(offer.message ?? "");
    if (
      !previous ||
      (previous !== "accepted" &&
        previous ===
          statusFor(offer.state, TradeManager.ETradeOfferState.Accepted))
    )
      continue;
    try {
      await handle(offer);
    } catch {
      console.error("Steam settlement deferred");
    }
  }
  for (const offer of received) {
    if (!ready()) return;
    try {
      await declineIncoming(offer);
    } catch {
      console.error("Incoming offer decline deferred");
    }
  }
}

export function bindOffers(
  manager: Manager,
  botId: string,
  ready = () => true,
) {
  let work = Promise.resolve();
  function enqueue(fn: () => Promise<unknown>) {
    if (!ready()) return;
    work = work
      .then(async () => {
        if (ready()) await fn();
      })
      .catch(() => {
        console.error("Steam event deferred");
      });
  }
  for (const event of ["sentOfferChanged", "unknownOfferSent"])
    manager.on(event, (offer: Offer) => enqueue(() => handle(offer)));
  manager.on("newOffer", (offer: Offer) =>
    enqueue(() => declineIncoming(offer)),
  );
  manager.on("offerList", (_: number, sent: Offer[], received: Offer[]) =>
    enqueue(() => reconcile(sent, received, ready)),
  );
  manager.on("pollData", (raw: unknown) => {
    const result = snapshot.safeParse(raw);
    if (!result.success) return;
    enqueue(() =>
      db.query(
        `INSERT INTO bot_poll_state (bot_id,data) VALUES ($1,$2)
    ON CONFLICT(bot_id) DO UPDATE SET data=excluded.data,updated=now()`,
        [botId, result.data],
      ),
    );
  });
  return () => work;
}
