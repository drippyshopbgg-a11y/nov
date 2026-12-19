import { z } from "zod";
import type { PoolClient } from "pg";
const player = z.object({
  steamid64: z.string().regex(/^\d{17}$/),
  stakeCents: z.int().positive(),
});
const record = z.object({
  id: z.string().regex(/^[\w-]{1,96}$/),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  host: player,
  guest: player.nullish(),
  stage: z.enum([
    "waiting",
    "joining",
    "countdown",
    "complete",
    "expired",
    "cancelled",
    "refunded",
  ]),
  winner: z
    .string()
    .regex(/^\d{17}$/)
    .nullish(),
  payoutCents: z.int().nonnegative().default(0),
});
// Server-side import only. Never accept a game outcome from the browser.
// Replayed snapshots and earlier revisions must not replace a settled result.
export async function recordCoinflip(q: PoolClient, input: unknown) {
  const g = record.parse(input);
  const result = await q.query(
    `INSERT INTO coinflips(id, created_at, updated_at, host, host_cents, guest, guest_cents, stage, winner, payout_cents)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,guest=excluded.guest,
      guest_cents=excluded.guest_cents,stage=excluded.stage,winner=excluded.winner,payout_cents=excluded.payout_cents
     WHERE coinflips.commitment IS NULL AND coinflips.updated_at < excluded.updated_at AND coinflips.created_at=excluded.created_at
       AND coinflips.host=excluded.host AND coinflips.host_cents=excluded.host_cents
       AND coinflips.stage IN ('waiting','joining','countdown')`,
    [
      g.id,
      g.createdAt,
      g.updatedAt,
      g.host.steamid64,
      g.host.stakeCents,
      g.guest?.steamid64,
      g.guest?.stakeCents,
      g.stage,
      g.winner,
      g.payoutCents,
    ],
  );
  return result.rowCount === 1;
}
