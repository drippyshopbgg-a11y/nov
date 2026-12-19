import { randomUUID } from "node:crypto";
import { z } from "zod";
import { C, Problem } from "../config";
import { db, tx } from "../db";
import { inventory } from "../inventory";
import {
  active,
  matches,
  statusFor,
  rustItem,
  type RustItem,
  type Direction,
} from "./offers";
import { unseal } from "../auth/trade-url";
export const assetList = z
  .array(z.string().regex(/^[1-9]\d{0,19}$/))
  .min(1)
  .max(50)
  .refine((a) => new Set(a).size === a.length);
export type Deposit = {
  kind?: Direction;
  id: string;
  steamid64: string;
  total_cents: string;
  offer_id: string | null;
  status: string;
  created: Date;
};
export type SentOffer = {
  id: string;
  partner: { getSteamID64(): string };
  state: number;
  isOurOffer: boolean;
  itemsToGive: unknown[];
  itemsToReceive: RustItem[];
  message?: string;
};
export const message = (id: string) => "Rustyball deposit " + id;
export function view(row: Deposit) {
  return {
    id: row.id,
    kind: row.kind ?? "deposit",
    status: row.status,
    lockedUsd: Number(row.total_cents) / 100,
    created: row.created,
    offerUrl:
      !C.BOT_MOCK_MODE && row.offer_id
        ? "https://steamcommunity.com/tradeoffer/" + row.offer_id + "/"
        : null,
  };
}
export async function deposit(
  user: string,
  raw: unknown,
  key: string,
  expected?: number,
) {
  const ids = assetList.parse(raw).sort();
  z.uuid().parse(key);
  const existing = async () => {
    const r = await db.query(
      "SELECT d.*,ARRAY(SELECT assetid FROM deposit_items WHERE deposit_id=d.id) assets FROM deposits d WHERE steamid64=$1 AND request_key=$2",
      [user, key],
    );
    if (!r.rowCount) return null;
    if (JSON.stringify(r.rows[0].assets.sort()) !== JSON.stringify(ids))
      throw new Problem(
        409,
        "This request key already belongs to a different selection.",
      );
    return view(r.rows[0]);
  };
  const old = await existing();
  if (old) return old;
  const profile = await db.query(
    "SELECT trade_url_cipher FROM users WHERE steamid64=$1",
    [user],
  );
  if (!profile.rows[0]?.trade_url_cipher)
    throw new Problem(400, "Save your trade URL first.");
  unseal(profile.rows[0].trade_url_cipher, user);
  const fresh = await inventory(user, true);
  const selected = ids.map((id) => {
    const item = fresh.items.find((i) => i.assetid === id);
    if (!item)
      throw new Problem(
        409,
        "A selected item is missing or no longer tradable. Refresh your inventory.",
      );
    return item;
  });
  const names = selected.map((item) => item.name);
  try {
    return await tx(async (q) => {
      const prices = await q.query(
        "SELECT market_hash_name,price_cents FROM item_prices WHERE provider=$1 AND market_hash_name=ANY($2) AND price_cents>0 AND updated_at>now()-interval '1 hour' ORDER BY market_hash_name FOR SHARE",
        [C.PRICE_PROVIDER, names],
      );
      const cents = names.map(
        (name) =>
          prices.rows.find((p) => p.market_hash_name === name)
            ?.price_cents as number,
      );
      if (cents.some((v) => !Number.isSafeInteger(v) || v <= 0))
        throw new Problem(
          409,
          "Missing or stale quote. Wait for pricing to refresh.",
        );
      // A previous quote for the same skin must never rescue a missing or stale fresh quote.
      if (
        C.PRICE_PROVIDER === "steamwebapi" &&
        selected.some(
          (item, index) =>
            !item.priceUsd ||
            Math.round(item.priceUsd * 100) !== cents[index] ||
            (item.priceUpdatedAt &&
              (Date.parse(item.priceUpdatedAt) <= Date.now() - 3600000 ||
                item.priceUpdatedAt > fresh.syncedAt)),
        )
      )
        throw new Problem(
          409,
          "Missing, stale or changed USD quote. Refresh your inventory.",
        );
      const total = cents.reduce((a, b) => a + b, 0);
      if (expected !== undefined && expected !== total)
        throw new Problem(
          409,
          "Prices changed. Review the refreshed values before depositing.",
        );
      const id = randomUUID();
      const out = await q.query(
        "INSERT INTO deposits(id,steamid64,request_key,total_cents,status) VALUES($1,$2,$3,$4,'queued') RETURNING *",
        [id, user, key, total],
      );
      await q.query(
        "INSERT INTO deposit_items(deposit_id,assetid,market_hash_name,cents,icon_url) SELECT $1,* FROM unnest($2::text[],$3::text[],$4::integer[],$5::text[])",
        [id, ids, names, cents, selected.map((i) => i.iconUrl || "")],
      );
      return view(out.rows[0]);
    });
  } catch (e) {
    if ((e as { code?: string }).code !== "23505") throw e;
    const replay = await existing();
    if (replay) return replay;
    throw new Problem(409, "An item is already reserved or deposited.");
  }
}
export { active };
export async function claim() {
  return tx(async (q) => {
    const r = await q.query<Deposit>(
      "UPDATE deposits SET status='sending',updated=now() WHERE id=(SELECT id FROM deposits WHERE status='queued' ORDER BY created LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *",
    );
    if (!r.rowCount) return null;
    const d = r.rows[0];
    const url = (
      await q.query("SELECT trade_url_cipher FROM users WHERE steamid64=$1", [
        d.steamid64,
      ])
    ).rows[0].trade_url_cipher;
    const items = await q.query(
      "SELECT assetid FROM deposit_items WHERE deposit_id=$1",
      [d.id],
    );
    try {
      return {
        ...d,
        url: unseal(url, d.steamid64),
        assets: items.rows.map((i) => rustItem(i.assetid)),
      };
    } catch {
      // A damaged encrypted link must not block every job behind it.
      await q.query(
        "UPDATE deposits SET status='failed',updated=now() WHERE id=$1",
        [d.id],
      );
      await q.query(
        "UPDATE deposit_items SET reserved=false WHERE deposit_id=$1",
        [d.id],
      );
      return null;
    }
  });
}
export async function failedBeforeSend(id: string) {
  await tx(async (q) => {
    const result = await q.query(
      "UPDATE deposits SET status='failed',updated=now() WHERE id=$1 AND status='sending' AND offer_id IS NULL",
      [id],
    );
    if (result.rowCount)
      await q.query(
        "UPDATE deposit_items SET reserved=false WHERE deposit_id=$1",
        [id],
      );
  });
}
// Only invoked inside the bot process. No HTTP handler accepts an offer state.
export async function observe(
  offer: SentOffer,
  acceptedState: number,
  mapping?: ReadonlyMap<string, string>,
) {
  if (!offer.isOurOffer || !offer.id) return false;
  const ref = offer.message?.match(/^Rustyball deposit ([\da-f-]{36})$/)?.[1];
  const fallback = z.uuid().safeParse(ref);
  return tx(async (q) => {
    const found = await q.query<Deposit>(
      "SELECT * FROM deposits WHERE (offer_id=$1 OR (offer_id IS NULL AND id=$2)) AND status=ANY($3) FOR UPDATE",
      [offer.id, fallback.success ? fallback.data : null, active],
    );
    if (found.rowCount !== 1) return false;
    const d = found.rows[0];
    const expected = (
      await q.query(
        "SELECT assetid FROM deposit_items WHERE deposit_id=$1 AND reserved",
        [d.id],
      )
    ).rows
      .map((r) => r.assetid as string)
      .sort();
    if (!matches(offer, "deposit", d.steamid64, expected)) return false;
    const next = statusFor(offer.state, acceptedState);
    if (!next) return false;
    await q.query(
      "UPDATE deposits SET offer_id=$2,status=$3,updated=now() WHERE id=$1",
      [d.id, offer.id, next],
    );
    if (next === "accepted") {
      // Only a completed Steam exchange establishes the new inventory IDs.
      const assigned = expected.map(
        (id) => mapping?.get(id) ?? (C.BOT_MOCK_MODE && !mapping ? id : ""),
      );
      if (
        new Set(assigned).size !== expected.length ||
        assigned.some((id) => !/^[1-9]\d{0,19}$/.test(id))
      )
        throw Error("Missing received asset mapping");
      await q.query(
        "UPDATE deposit_items i SET bot_assetid=m.new_id FROM unnest($2::text[], $3::text[]) m(old_id,new_id) WHERE i.deposit_id=$1 AND i.assetid=m.old_id",
        [d.id, expected, assigned],
      );
      await q.query(
        "INSERT INTO credits(deposit_id,offer_id,steamid64,cents) VALUES($1,$2,$3,$4)",
        [d.id, offer.id, d.steamid64, d.total_cents],
      );
      await q.query(
        "UPDATE users SET balance_cents=balance_cents+$2 WHERE steamid64=$1",
        [d.steamid64, d.total_cents],
      );
      return true;
    }
    if (!active.includes(next))
      await q.query(
        "UPDATE deposit_items SET reserved=false WHERE deposit_id=$1",
        [d.id],
      );
    return false;
  });
}
