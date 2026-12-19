import { db } from "./db";
import { C, Problem } from "./config";

const limit = 20;
export async function account(id: string, before: unknown) {
  if (
    before !== undefined &&
    (typeof before !== "string" || !/^[\w-]{1,96}$/.test(before))
  )
    throw new Problem(400, "Invalid history cursor.");

  // The original importer remains available only to the standalone fixture demo.
  if (
    !C.DEMO_LOGIN ||
    (
      await db.query(
        "SELECT 1 FROM coinflips WHERE commitment IS NOT NULL LIMIT 1",
      )
    ).rowCount
  ) {
    const {
      rows: [result],
    } = await db.query(
      `WITH mine AS (
      SELECT id,created_at AS "createdAt",CASE WHEN host=$1 THEN host_cents ELSE guest_cents END AS "stakeCents",
      CASE WHEN winner=$1 THEN payout_cents ELSE 0 END AS "wonCents",
      CASE WHEN winner=$1 THEN 'Won' WHEN stage='complete' THEN 'Lost' WHEN stage='countdown' THEN 'Waiting' ELSE initcap(stage) END AS status
      FROM coinflips WHERE commitment IS NOT NULL AND $1 IN(host,guest)
    ), boundary AS (SELECT * FROM mine WHERE id=$2), page AS (
      SELECT * FROM mine WHERE $2::text IS NULL OR ("createdAt",id)<(SELECT "createdAt",id FROM boundary)
      ORDER BY "createdAt" DESC,id DESC LIMIT $3)
    SELECT ($2::text IS NULL OR EXISTS (SELECT 1 FROM boundary)) valid,
    coalesce(sum("stakeCents"),0) deposited,coalesce(sum("wonCents"),0) won,
    (SELECT json_agg(page ORDER BY "createdAt" DESC,id DESC) FROM page) games
    FROM mine WHERE status IN ('Won','Lost')`,
      [id, before ?? null, limit + 1],
    );
    if (!result.valid) throw new Problem(400, "Invalid history cursor.");
    const games = (result.games ?? []).slice(0, limit);
    return {
      depositedUsd: Number(result.deposited) / 100,
      totalWonUsd: Number(result.won) / 100,
      profitUsd: (Number(result.won) - Number(result.deposited)) / 100,
      games,
      next: result.games?.length > limit ? games.at(-1).id : null,
    };
  }
  // Both aggregates and the page see the same PostgreSQL snapshot. A cursor
  // is valid only for a participant. No opponent identifiers leave the server.
  const {
    rows: [row],
  } = await db.query(
    `WITH totals AS (
       SELECT coalesce((SELECT sum(cents) FROM credits WHERE steamid64=$1),0) deposited,
              coalesce((SELECT sum(payout_cents) FROM coinflips WHERE winner=$1),0) won
     ), boundary AS (
       SELECT created_at,id FROM coinflips WHERE id=$2 AND $1 IN (host,guest)
     ), page AS (
       SELECT id, created_at AS "createdAt",
         CASE WHEN host=$1 THEN host_cents ELSE guest_cents END AS "stakeCents",
         CASE WHEN winner=$1 THEN payout_cents ELSE 0 END AS "wonCents",
         CASE WHEN winner=$1 THEN 'Won' WHEN stage='complete' THEN 'Lost'
              WHEN stage='countdown' THEN 'Flipping' ELSE initcap(stage) END AS status
       FROM coinflips WHERE (host=$1 OR guest=$1)
         AND ($2::text IS NULL OR (created_at,id) < (SELECT created_at,id FROM boundary))
       ORDER BY created_at DESC,id DESC LIMIT $3
     )
     SELECT deposited,won,won-deposited AS profit,
       ($2::text IS NULL OR EXISTS (SELECT 1 FROM boundary)) AS valid,
       coalesce((SELECT json_agg(page ORDER BY "createdAt" DESC,id DESC) FROM page),'[]') AS games
     FROM totals`,
    [id, before ?? null, limit + 1],
  );
  if (!row.valid) throw new Problem(400, "Invalid history cursor.");
  const games = row.games.slice(0, limit);
  return {
    depositedUsd: Number(row.deposited) / 100,
    totalWonUsd: Number(row.won) / 100,
    profitUsd: Number(row.profit) / 100,
    games,
    next: row.games.length > limit ? games.at(-1).id : null,
  };
}
