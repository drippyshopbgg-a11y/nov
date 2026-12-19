import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { unseal } from "../auth/trade-url";
import { Problem } from "../config";
import { db, tx } from "../db";
import { assetList, view, type Deposit, type SentOffer } from "./deposits";
import { matches, active, rustItem, statusFor } from "./offers";

export const withdrawalMessage = (id: string) => "Rustyball withdrawal " + id;
export const eligible = `
 SELECT i.bot_assetid,i.deposit_id,i.assetid,i.market_hash_name,i.cents,i.icon_url,c.created
 FROM deposit_items i
 JOIN credits c ON c.deposit_id=i.deposit_id
 JOIN deposits d ON d.id=c.deposit_id AND d.status='accepted' AND d.steamid64=c.steamid64
 WHERE coalesce(i.owner_id,c.steamid64)=$1 AND i.flip_lock IS NULL AND i.reserved AND i.bot_assetid IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM withdrawal_items w WHERE w.bot_assetid=i.bot_assetid AND w.reserved)`;

export async function withdrawable(user: string) {
  const result = await db.query(
    eligible + " ORDER BY i.market_hash_name,i.bot_assetid",
    [user],
  );
  return result.rows.map((i) => ({
    assetid: i.bot_assetid,
    name: i.market_hash_name,
    priceUsd: i.cents / 100,
  }));
}

export async function withdraw(
  user: string,
  raw: unknown,
  key: string,
  expected?: number,
) {
  const ids = assetList.parse(raw).sort();
  z.uuid().parse(key);
  return tx(async (q) => {
    // Serialize reservations and idempotent retries for this account.
    const account = (
      await q.query(
        "SELECT trade_url_cipher FROM users WHERE steamid64=$1 FOR UPDATE",
        [user],
      )
    ).rows[0];
    const replay = (
      await q.query(
        `SELECT w.*, ARRAY(SELECT bot_assetid FROM withdrawal_items WHERE withdrawal_id=w.id) assets
       FROM withdrawals w WHERE steamid64=$1 AND request_key=$2`,
        [user, key],
      )
    ).rows[0];
    if (replay) {
      if (JSON.stringify(replay.assets.sort()) !== JSON.stringify(ids))
        throw new Problem(
          409,
          "This request key belongs to a different selection.",
        );
      return view({ ...replay, kind: "withdrawal" });
    }
    if (!account?.trade_url_cipher)
      throw new Problem(400, "Save your trade URL first.");
    unseal(account.trade_url_cipher, user);
    const items = (
      await q.query(
        eligible +
          " AND i.bot_assetid=ANY($2) ORDER BY i.bot_assetid FOR UPDATE OF i",
        [user, ids],
      )
    ).rows;
    if (items.length !== ids.length)
      throw new Problem(409, "A selected skin is unavailable.");
    const total = items.reduce((sum: number, i) => sum + i.cents, 0);
    if (expected !== undefined && expected !== total)
      throw new Problem(409, "Review the selected value before withdrawing.");
    const held = await q.query(
      "UPDATE users SET held_cents=held_cents+$2 WHERE steamid64=$1 AND balance_cents-held_cents >= $2",
      [user, total],
    );
    if (!held.rowCount)
      throw new Problem(409, "Insufficient available balance.");
    const id = randomUUID();
    const out = await q.query(
      "INSERT INTO withdrawals(id,steamid64,request_key,total_cents,status) VALUES($1,$2,$3,$4,'queued') RETURNING *",
      [id, user, key, total],
    );
    await q.query(
      `INSERT INTO withdrawal_items(withdrawal_id,deposit_id,assetid,bot_assetid)
    SELECT $1,deposit_id,assetid,bot_assetid FROM deposit_items WHERE reserved AND bot_assetid=ANY($2)`,
      [id, ids],
    );
    return view({ ...out.rows[0], kind: "withdrawal" });
  });
}

async function settle(
  q: PoolClient,
  w: Deposit,
  next: string,
  offerId: string | null,
) {
  await q.query(
    "UPDATE withdrawals SET status=$2,offer_id=$3,updated=now() WHERE id=$1",
    [w.id, next, offerId],
  );
  if (active.includes(next)) return;
  // Use the same account-before-item lock order as game entry and payout.
  const owner = await q.query(
    "SELECT steamid64 FROM users WHERE steamid64=$1 AND held_cents >= $2 FOR UPDATE",
    [w.steamid64, w.total_cents],
  );
  if (!owner.rowCount) throw Error("Withdrawal hold mismatch");
  const paid = next === "accepted";
  if (paid) {
    await q.query(
      "INSERT INTO debits(withdrawal_id,offer_id,steamid64,cents) VALUES($1,$2,$3,$4)",
      [w.id, offerId, w.steamid64, w.total_cents],
    );
    const released = await q.query(
      `UPDATE deposit_items i SET reserved=false FROM withdrawal_items wi JOIN credits c ON c.deposit_id=wi.deposit_id
      WHERE wi.withdrawal_id=$1 AND coalesce(i.owner_id,c.steamid64)=$2 AND wi.reserved AND i.deposit_id=wi.deposit_id AND i.assetid=wi.assetid
      AND i.reserved AND i.flip_lock IS NULL AND i.bot_assetid=wi.bot_assetid RETURNING i.cents`,
      [w.id, w.steamid64],
    );
    if (
      released.rows.reduce((sum, i) => sum + i.cents, 0) !==
      Number(w.total_cents)
    )
      throw Error("Withdrawal item mismatch");
  }
  await q.query(
    "UPDATE users SET held_cents=held_cents-$2,balance_cents=balance_cents-$3 WHERE steamid64=$1",
    [w.steamid64, w.total_cents, paid ? w.total_cents : 0],
  );
  await q.query(
    "UPDATE withdrawal_items SET reserved=false WHERE withdrawal_id=$1",
    [w.id],
  );
}

export async function claimWithdrawal() {
  return tx(async (q) => {
    const w = (
      await q.query<Deposit>(`UPDATE withdrawals SET status='sending',updated=now() WHERE id=(
   SELECT id FROM withdrawals WHERE status='queued' ORDER BY created LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`)
    ).rows[0];
    if (!w) return null;
    const account = (
      await q.query(
        "SELECT trade_url_cipher FROM users WHERE steamid64=$1 AND held_cents >= $2 AND balance_cents >= held_cents",
        [w.steamid64, w.total_cents],
      )
    ).rows[0];
    const items = (
      await q.query(
        `SELECT wi.bot_assetid,i.cents FROM withdrawal_items wi
   JOIN deposit_items i USING(deposit_id,assetid,bot_assetid) JOIN credits c ON c.deposit_id=i.deposit_id
   WHERE wi.withdrawal_id=$1 AND coalesce(i.owner_id,c.steamid64)=$2 AND i.flip_lock IS NULL AND wi.reserved AND i.reserved`,
        [w.id, w.steamid64],
      )
    ).rows;
    try {
      if (
        !account ||
        items.reduce((sum, i) => sum + i.cents, 0) !== Number(w.total_cents)
      )
        throw Error("Missing reservation");
      return {
        ...w,
        url: unseal(account.trade_url_cipher, w.steamid64),
        assets: items.map((i) => rustItem(i.bot_assetid)),
      };
    } catch {
      await settle(q, w, "failed", null);
      return null;
    }
  });
}
export async function withdrawalFailed(id: string) {
  await tx(async (q) => {
    const w = (
      await q.query<Deposit>(
        "SELECT * FROM withdrawals WHERE id=$1 AND status='sending' AND offer_id IS NULL FOR UPDATE",
        [id],
      )
    ).rows[0];
    if (w) await settle(q, w, "failed", null);
  });
}

export async function observeWithdrawal(
  offer: SentOffer,
  acceptedState: number,
) {
  const next = statusFor(offer.state, acceptedState);
  if (!next || !offer.isOurOffer || !offer.id) return false;
  const ref = z
    .uuid()
    .safeParse(
      offer.message?.match(/^Rustyball withdrawal ([\da-f-]{36})$/)?.[1],
    );
  return tx(async (q) => {
    const r = await q.query<Deposit>(
      "SELECT * FROM withdrawals WHERE (offer_id=$1 OR (offer_id IS NULL AND id=$2)) AND status=ANY($3) FOR UPDATE",
      [offer.id, ref.success ? ref.data : null, active],
    );
    if (r.rowCount !== 1) return false;
    const w = r.rows[0];
    const items = await q.query(
      "SELECT bot_assetid FROM withdrawal_items WHERE withdrawal_id=$1 AND reserved",
      [w.id],
    );
    if (
      !matches(
        offer,
        "withdrawal",
        w.steamid64,
        items.rows.map((i) => i.bot_assetid),
      )
    )
      return false;
    await settle(q, w, next, offer.id);
    return next === "accepted";
  });
}
