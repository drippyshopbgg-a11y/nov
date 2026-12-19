import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { C, Problem } from "./config";
import { db, tx } from "./db";
import { eligible } from "./bot/withdrawals";
import {
  feeInCents,
  fundedDraw,
  hashText,
  type FlipEntry,
  type FlipItem,
} from "./flip-proof";

const hex = z.string().regex(/^[0-9a-f]{64}$/);
export const gameKey = z.string().regex(/^pg-[0-9a-f-]{36}$/);
const selection = {
  ids: z
    .array(z.string().regex(/^[1-9]\d{0,19}$/))
    .min(1)
    .max(20)
    .refine((a) => new Set(a).size === a.length),
  nonce: hex,
  feeBps: z.int().min(0).max(9999),
  mode: z.enum(["live", "mock"]),
};
export const wager = z.discriminatedUnion("action", [
  z
    .object({
      ...selection,
      action: z.literal("create"),
      side: z.enum(["Sun", "Frost"]),
    })
    .strict(),
  z
    .object({
      ...selection,
      action: z.literal("join"),
      game: gameKey,
      commitment: hex,
    })
    .strict(),
]);
export type Actor = {
  steamid64: string;
  player: string;
  name: string;
  avatar: number;
  avatarUrl?: string;
};
type Row = {
  id: string;
  host: string;
  guest: string | null;
  stage: "waiting" | "countdown" | "complete" | "cancelled" | "expired";
  host_cents: string;
  guest_cents: string | null;
  entries: FlipEntry[];
  fee_bps: number;
  fee_cents: string;
  ticket: string | null;
  commitment: string;
  winner: string | null;
  created_at: Date;
  updated_at: Date;
  deadline: Date;
  secret_seed: string;
};
type ItemRow = {
  bot_assetid: string;
  market_hash_name: string;
  cents: number;
  icon_url: string;
  created: Date;
};
export function skin(i: ItemRow): FlipItem {
  return {
    id: i.bot_assetid,
    itemId: i.bot_assetid,
    name: i.market_hash_name,
    price: i.cents,
    asof: i.created.getTime(),
    source: "Deposit USD",
    rarity: "Deposited",
    kind: 0,
    iconUrl: i.icon_url,
  };
}
export function publicGame(g: Row) {
  const done = g.stage === "complete",
    final = done || g.stage === "expired" || g.stage === "cancelled";
  return {
    id: g.id,
    kind: "Coinflip" as const,
    stage: g.stage,
    entries: g.entries,
    created: +g.created_at,
    deadline: +g.deadline,
    commitment: g.commitment,
    feeBps: g.fee_bps,
    fee: Number(g.fee_cents),
    pot: Number(g.host_cents) + Number(g.guest_cents),
    finished: final ? +g.updated_at : null,
    ticket: done ? Number(g.ticket) : null,
    winner: done ? g.entries[g.host === g.winner ? 0 : 1].id : null,
    ...(done ? { seed: g.secret_seed } : {}),
  };
}
function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Problem(409, message);
}
const gameLock =
  "SELECT * FROM coinflips WHERE commitment IS NOT NULL AND id=$1 FOR UPDATE";
const accountLock =
  "SELECT steamid64 FROM users WHERE steamid64=ANY($1::text[]) ORDER BY steamid64 FOR UPDATE";
export const mode = () => (C.BOT_MOCK_MODE ? "mock" : "live");
export async function enter(actor: Actor, input: unknown) {
  const b = wager.parse(input),
    user = actor.steamid64,
    ids = [...b.ids].sort();
  ensure(b.mode === mode(), "The game mode changed. Reload the lobby.");
  const fingerprint = await hashText(JSON.stringify({ ...b, ids }));
  return tx(async (q) => {
    // Lock order: game, accounts in Steam ID order, custody rows in asset order.
    // Creation has no existing game to lock. Withdrawal uses the same account lock.
    const old =
      b.action === "join"
        ? (await q.query<Row>(gameLock, [b.game])).rows[0]
        : undefined;
    ensure(
      (await q.query(accountLock, [[user]])).rowCount,
      "Deposit skins before entering.",
    );
    const replay = (
      await q.query(
        "SELECT game,fingerprint FROM flip_requests WHERE steamid64=$1 AND nonce=$2",
        [user, b.nonce],
      )
    ).rows[0];
    if (replay) {
      ensure(
        replay.fingerprint === fingerprint,
        "Request ID already used for a different entry.",
      );
      return { game: replay.game as string };
    }
    if (b.action === "join") {
      ensure(
        old && old.stage === "waiting" && old.commitment === b.commitment,
        "Room changed or closed.",
      );
      ensure(
        old.host !== user && old.entries[0].id !== actor.player,
        "You already entered this coinflip.",
      );
    } else {
      const count = await q.query(
        "SELECT id FROM coinflips WHERE commitment IS NOT NULL AND host=$1 AND stage IN ('waiting','countdown') LIMIT 3",
        [user],
      );
      ensure(count.rows.length < 3, "Finish an active flip first.");
    }
    const bps = old?.fee_bps ?? C.COINFLIP_FEE_BPS;
    ensure(bps === b.feeBps, "The service fee changed. Review the room again.");
    const items = (
      await q.query<ItemRow>(
        eligible +
          " AND i.bot_assetid=ANY($2::text[]) ORDER BY i.bot_assetid FOR UPDATE OF i",
        [user, ids],
      )
    ).rows.map(skin);
    ensure(
      items.length === ids.length,
      "A selected deposit is unavailable or locked.",
    );
    const amount = items.reduce((sum, s) => sum + s.price, 0),
      pot = Number(old?.host_cents ?? 0) + amount;
    ensure(
      !old || (amount * 100 >= pot * 47 && amount * 100 <= pot * 53),
      "Each side needs a 47% to 53% chance.",
    );
    const entry: FlipEntry = {
      id: actor.player,
      name: actor.name,
      avatar: actor.avatar,
      avatarUrl: actor.avatarUrl,
      items,
      amount,
      nonce: b.nonce,
      side:
        b.action === "create"
          ? b.side
          : old!.entries[0].side === "Sun"
            ? "Frost"
            : "Sun",
    };
    const id = old?.id ?? "pg-" + randomUUID();
    if (old) {
      const changed = await q.query(
        `UPDATE coinflips SET guest=$2,guest_cents=$3,stage='countdown',entries=$4,fee_cents=$5,
    updated_at=clock_timestamp(),deadline=clock_timestamp()+interval '10 seconds'
    WHERE id=$1 AND stage='waiting' AND deadline>clock_timestamp()`,
        [
          id,
          user,
          amount,
          JSON.stringify([...old.entries, entry]),
          feeInCents(pot, bps),
        ],
      );
      ensure(changed.rowCount, "Room expired.");
    } else {
      const seed = randomBytes(32).toString("hex");
      await q.query(
        `INSERT INTO coinflips(id,host,host_cents,created_at,updated_at,stage,deadline,entries,fee_bps,secret_seed,commitment)
     VALUES($1,$2,$3,statement_timestamp(),statement_timestamp(),'waiting',statement_timestamp()+interval '2 hours',$4,$5,$6,$7)`,
        [
          id,
          user,
          amount,
          JSON.stringify([entry]),
          bps,
          seed,
          await hashText(seed),
        ],
      );
    }
    const funds = await q.query(
      "UPDATE users SET held_cents=held_cents+$2 WHERE steamid64=$1 AND balance_cents-held_cents >= $2",
      [user, amount],
    );
    ensure(funds.rowCount, "Insufficient available balance.");
    const reserved = await q.query(
      "UPDATE deposit_items SET flip_lock=$1 WHERE reserved AND flip_lock IS NULL AND bot_assetid=ANY($2::text[])",
      [id, ids],
    );
    ensure(reserved.rowCount === ids.length, "Item reservation changed.");
    await q.query(
      "INSERT INTO flip_ledger(game,steamid64,event,cents) VALUES($1,$2,'hold',$3)",
      [id, user, amount],
    );
    await q.query("INSERT INTO flip_requests VALUES($1,$2,$3,$4)", [
      user,
      b.nonce,
      id,
      fingerprint,
    ]);
    return { game: id };
  });
}

// Call only after SELECT FOR UPDATE. All effects commit with the final game row.
async function closeLocked(q: PoolClient, g: Row, cancel: boolean) {
  const users = g.guest ? [g.host, g.guest] : [g.host];
  const stakes = [Number(g.host_cents), Number(g.guest_cents)];
  const group = await q.query(accountLock, [users]);
  ensure(group.rowCount === users.length, "Missing participant.");
  const locked = await q.query(
    `SELECT i.bot_assetid,i.cents,coalesce(i.owner_id,c.steamid64) owner
 FROM deposit_items i JOIN credits c USING(deposit_id) WHERE i.flip_lock=$1 AND i.reserved
 ORDER BY i.bot_assetid FOR UPDATE OF i`,
    [g.id],
  );
  const byId = new Map(locked.rows.map((i) => [i.bot_assetid, i]));
  ensure(
    g.entries.length === users.length &&
      g.entries.every(
        (e, n) =>
          e.amount === stakes[n] &&
          e.items.reduce((v, s) => v + s.price, 0) === stakes[n] &&
          e.items.every((s) => {
            const row = byId.get(s.id);
            return (
              byId.delete(s.id) &&
              row.owner === users[n] &&
              row.cents === s.price
            );
          }),
      ) &&
      !byId.size,
    "Asset lock mismatch.",
  );
  if (!g.guest) {
    ensure(g.stage === "waiting", "Room is no longer open.");
    await q.query(
      "UPDATE users SET held_cents=held_cents-$2 WHERE steamid64=$1",
      [g.host, stakes[0]],
    );
    await q.query(
      "UPDATE deposit_items SET flip_lock=NULL WHERE flip_lock=$1",
      [g.id],
    );
    await q.query(
      "INSERT INTO flip_ledger(game,steamid64,event,cents) VALUES($1,$2,'release',$3)",
      [g.id, g.host, stakes[0]],
    );
    await q.query(
      "UPDATE coinflips SET stage=$2,updated_at=clock_timestamp() WHERE id=$1",
      [g.id, cancel ? "cancelled" : "expired"],
    );
    return;
  }
  ensure(
    !cancel &&
      g.stage === "countdown" &&
      (await hashText(g.secret_seed)) === g.commitment,
    "Invalid flip state.",
  );
  const pot = stakes[0] + stakes[1],
    fee = feeInCents(pot, g.fee_bps),
    prize = pot - fee;
  ensure(Number(g.fee_cents) === fee, "Fee mismatch.");
  const result = await fundedDraw(g.secret_seed, g.id, g.fee_bps, g.entries);
  const winner = users[result.ticket < stakes[0] ? 0 : 1];
  for (const [index, user] of users.entries()) {
    await q.query(
      "UPDATE users SET held_cents=held_cents-$2,balance_cents=balance_cents-$2+$3 WHERE steamid64=$1",
      [user, stakes[index], user === winner ? prize : 0],
    );
    await q.query(
      "INSERT INTO flip_ledger(game,steamid64,event,cents) VALUES($1,$2,'stake',$3)",
      [g.id, user, stakes[index]],
    );
  }
  await q.query(
    "INSERT INTO flip_ledger(game,steamid64,event,cents) VALUES($1,$2,'prize',$3),($1,$2,'fee',$4)",
    [g.id, winner, prize, fee],
  );
  await q.query(
    "UPDATE deposit_items SET owner_id=$2,flip_lock=NULL WHERE flip_lock=$1",
    [g.id, winner],
  );
  await q.query(
    `UPDATE coinflips SET winner=$2,ticket=$3,payout_cents=$4,updated_at=clock_timestamp(),stage='complete' WHERE id=$1`,
    [g.id, winner, result.ticket, prize],
  );
}
export async function cancelUnmatched(id: string, operator?: string) {
  return tx(async (q) => {
    const game = (await q.query<Row>(gameLock, [id])).rows[0];
    ensure(
      game && game.stage === "waiting" && game.entries[0].id !== operator,
      "Only an unmatched pot can be cancelled.",
    );
    await closeLocked(q, game, true);
    return { game: id };
  });
}
export async function settleDue(batch = 25) {
  // Process each due room separately. An invalid room rolls back and remains
  // eligible for recovery without blocking the other games behind it.
  let count = 0;
  const failed: string[] = [];
  while (count + failed.length < batch) {
    let candidate: string | undefined;
    try {
      const found = await tx(async (q) => {
        const due = (
          await q.query<Row>(
            `SELECT * FROM coinflips WHERE commitment IS NOT NULL AND stage IN ('waiting','countdown')
     AND deadline<=statement_timestamp() AND NOT (id=ANY($1::text[])) ORDER BY deadline,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
            [failed],
          )
        ).rows[0];
        if (!due) return false;
        candidate = due.id;
        await closeLocked(q, due, false);
        return true;
      });
      if (!found) break;
      count++;
    } catch (e) {
      if (!candidate) throw e;
      failed.push(candidate);
    }
  }
  if (failed.length)
    throw Error("Settlement deferred for " + failed.length + " room(s)");
  return count;
}

export async function fundedStats(user: string) {
  const {
    rows: [r],
  } = await db.query(
    `WITH settled AS (
  SELECT coalesce(sum(CASE WHEN host=$1 THEN host_cents ELSE guest_cents END),0) deposited,
   coalesce(sum(CASE WHEN winner=$1 THEN payout_cents ELSE 0 END),0) won
  FROM coinflips WHERE commitment IS NOT NULL AND stage='complete' AND $1 IN(host,guest))
 SELECT deposited,won,won-deposited AS profit FROM settled`,
    [user],
  );
  return {
    deposited: Number(r.deposited),
    won: Number(r.won),
    profit: Number(r.profit),
  };
}

const columns = `id,created_at,updated_at,deadline,stage,host,host_cents,guest_cents,entries,
 commitment,fee_bps,fee_cents,ticket,winner,CASE WHEN stage='complete' THEN secret_seed END AS secret_seed`;
export async function history(
  q: Pick<PoolClient, "query">,
  user: string | null,
  before?: string,
) {
  if (!user) return { history: [], hasOlder: false };
  const result = await q.query<Row>(
    `SELECT ${columns} FROM coinflips
 WHERE commitment IS NOT NULL AND $1 IN(host,guest) AND stage IN ('complete','cancelled','expired')
 AND ($2::text IS NULL OR (updated_at,id)<(SELECT updated_at,id FROM coinflips
 WHERE id=$2 AND commitment IS NOT NULL AND $1 IN(host,guest) AND stage IN ('complete','cancelled','expired')))
 ORDER BY updated_at DESC,id DESC LIMIT 31`,
    [user, before ?? null],
  );
  return {
    history: result.rows.slice(0, 30).map(publicGame),
    hasOlder: result.rows.length > 30,
  };
}
export async function lobby(user: string | null) {
  return tx(async (q) => {
    await q.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const games =
      await q.query<Row>(`(SELECT ${columns} FROM coinflips WHERE commitment IS NOT NULL
    AND stage IN ('waiting','countdown')) UNION ALL
    (SELECT ${columns} FROM coinflips WHERE commitment IS NOT NULL AND stage='complete' ORDER BY updated_at DESC,id DESC LIMIT 40)`);
    const result = await history(q, user);
    const items = user
      ? (
          await q.query<ItemRow>(
            eligible + " ORDER BY i.market_hash_name,i.bot_assetid",
            [user],
          )
        ).rows.map(skin)
      : [];
    const transfers = user
      ? (
          await q.query(
            "SELECT id,status,total_cents::float8 cents,offer_id FROM deposits WHERE steamid64=$1 ORDER BY created DESC LIMIT 10",
            [user],
          )
        ).rows.map((d) => ({
          id: d.id,
          status: d.status,
          cents: d.cents,
          offer:
            !C.BOT_MOCK_MODE &&
            d.status === "sent" &&
            /^[0-9]+$/.test(d.offer_id)
              ? d.offer_id
              : null,
        }))
      : [];
    const available = user
      ? (
          await q.query(
            "SELECT balance_cents-held_cents AS amount FROM users WHERE steamid64=$1",
            [user],
          )
        ).rows[0]?.amount
      : 0;
    const { rows: ranks } = await q.query(
      `WITH results AS (
   SELECT f.id,f.created_at,f.entries->0 AS profile,f.host AS who,f.winner,f.payout_cents FROM coinflips f WHERE f.commitment IS NOT NULL AND f.stage='complete'
   UNION ALL SELECT f.id,f.created_at,f.entries->1,f.guest,f.winner,f.payout_cents FROM coinflips f WHERE f.commitment IS NOT NULL AND f.stage='complete'),
   scores AS (SELECT who, count(*)::int played,count(*) FILTER (WHERE who=winner)::int wins, coalesce(sum(payout_cents) FILTER (WHERE who=winner),0) earned FROM results GROUP BY who),
   ranked AS (SELECT *,row_number() over(order by earned DESC,wins DESC,played DESC,who)::int rank FROM scores),
   profiles AS (SELECT DISTINCT ON (who) who,profile FROM results ORDER BY who,created_at DESC,id DESC)
   SELECT profile->>'id' AS id,profile->>'name' AS name,(profile->>'avatar')::int avatar,profile->>'avatarUrl' AS "avatarUrl",
    played,wins,earned::float8 earned,rank FROM ranked JOIN profiles USING(who) WHERE rank<=100 OR who=$1 ORDER BY rank`,
      [user],
    );
    const {
      rows: [stats],
    } =
      await q.query(`SELECT transaction_timestamp() AS db_time,count(*)::int games,coalesce(sum(host_cents+guest_cents),0)::float8 volume,
   coalesce(sum(fee_cents),0)::float8 fees,(SELECT count(*)::int FROM users) users FROM coinflips WHERE commitment IS NOT NULL AND stage='complete'`);
    const { db_time, ...totals } = stats;
    return {
      ...result,
      games: games.rows.map(publicGame),
      ranks,
      stats: totals,
      now: +db_time,
      custody: {
        transfers,
        mode: mode(),
        linked: !!user,
        feeBps: C.COINFLIP_FEE_BPS,
        available: Number(available ?? 0),
        items,
      },
    };
  });
}

export async function flipAdmin() {
  const games = await db.query<Row>(
    `SELECT ${columns} FROM coinflips WHERE commitment IS NOT NULL ORDER BY created_at DESC LIMIT 100`,
  );
  const tickets =
    await db.query(`SELECT game,message,reply,submitted,replied,f.entries->0->>'name' AS name,f.host_cents::float8 pot,
 f.updated_at AS finished FROM flip_support JOIN coinflips f ON f.id=game ORDER BY (reply IS NULL) DESC,submitted DESC LIMIT 100`);
  return {
    games: games.rows.map(publicGame),
    support: tickets.rows.map((t) => ({
      ...t,
      submitted: +t.submitted,
      replied: t.replied ? +t.replied : null,
      finished: +t.finished,
    })),
  };
}
export async function ticket(user: string, game: string, message?: string) {
  if (message) {
    const sent = await db.query(
      `INSERT INTO flip_support(game,message) SELECT id,$3 FROM coinflips
 WHERE id=$1 AND host=$2 AND commitment IS NOT NULL AND stage='expired' ON CONFLICT DO NOTHING`,
      [game, user, message],
    );
    ensure(sent.rowCount, "Missing flip or duplicate request.");
  }
  const row = (
    await db.query(
      `SELECT game,message,reply,submitted,replied FROM flip_support JOIN coinflips f ON f.id=game WHERE game=$1 AND f.host=$2`,
      [game, user],
    )
  ).rows[0];
  return row
    ? {
        ...row,
        submitted: +row.submitted,
        replied: row.replied ? +row.replied : null,
      }
    : null;
}
