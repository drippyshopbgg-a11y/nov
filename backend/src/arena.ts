import { deposit } from "./bot/deposits";
import {
  mode,
  wager,
  gameKey,
  lobby,
  enter,
  history,
  fundedStats,
  cancelUnmatched,
  flipAdmin,
  ticket,
} from "./funded";
import { timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { z } from "zod";
import { C, Problem } from "./config";
import { limit, tx, redis, db } from "./db";
import { seal } from "./auth/trade-url";
import { visibleItems } from "./inventory";
import { verifyDemoSelection } from "./bot/mock";
import { priced } from "./pricing";
const id = z.string().regex(/^7656\d{13}$/);
const command = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("deposit"),
    steamid64: id,
    mode: z.enum(["live", "mock"]),
    requestId: z.uuid(),
    ids: z
      .array(z.string().regex(/^[1-9]\d{0,19}$/))
      .min(1)
      .max(20),
    expectedCents: z.int().positive(),
  }),
  z.object({ op: z.literal("lobby"), steamid64: id.nullable() }),
  z.object({ op: z.literal("history"), steamid64: id, before: gameKey }),
  z.object({
    op: z.literal("enter"),
    actor: z.object({
      steamid64: id,
      player: z.string().regex(/^[a-f0-9]{64}$/),
      name: z.string().min(1).max(256),
      avatar: z.int().min(0).max(15),
      avatarUrl: z.string().max(2048).optional(),
    }),
    wager,
  }),
  z.object({
    op: z.literal("ticket"),
    steamid64: id,
    game: gameKey,
    message: z.string().trim().min(1).max(1000).optional(),
  }),
  z.object({ op: z.literal("admin") }),
  z.object({
    op: z.literal("cancel"),
    game: gameKey,
    operator: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.object({
    op: z.literal("reply"),
    game: gameKey,
    message: z.string().trim().min(1).max(1000),
  }),
]);
const input = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("verify"),
    steamid64: id,
    ids: z
      .array(z.string().regex(/^[1-9]\d{0,19}$/))
      .min(1)
      .max(20),
  }),
  z.object({ op: z.literal("stock"), steamid64: id }),
  z.object({
    op: z.literal("account"),
    steamid64: id,
    profile: z.object({
      persona: z.string().max(256),
      avatarUrl: z.string().max(2048),
    }),
    tradeUrl: z.string().optional(),
    stats: z
      .object({
        deposited: z.int().nonnegative(),
        won: z.int().nonnegative(),
      })
      .optional(),
  }),
]);
// Server-only. No cookies, browser-supplied identity, credit or payout operations.
export const arenaService: RequestHandler = async (req, res) => {
  res.set("Cache-Control", "no-store");
  const secret = process.env.ARENA_SERVICE_SECRET;
  if (!secret || secret.length < 32 || req.get("origin"))
    throw new Problem(404, "Not found.");
  const given = Buffer.from(req.get("authorization") ?? ""),
    expected = Buffer.from("Bearer " + secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    throw new Problem(401, "Unauthorized");
  if (!["account", "stock", "verify"].includes(req.body?.op)) {
    const parsed = command.safeParse(req.body);
    if (!parsed.success) throw new Problem(400, "Invalid coinflip request.");
    const cmd = parsed.data;
    // The Worker supplies the verified identity and authorizes admin-only operations.
    switch (cmd.op) {
      case "deposit": {
        if (cmd.mode !== mode())
          throw new Problem(409, "The game mode changed. Reload the lobby.");
        await limit("deposit:" + cmd.steamid64, 5, 60);
        if (!C.BOT_MOCK_MODE && !(await redis.exists("bot-up")))
          throw new Problem(409, "Trade bot offline. Please try later.");
        res.json(
          await deposit(
            cmd.steamid64,
            cmd.ids,
            cmd.requestId,
            cmd.expectedCents,
          ),
        );
        return;
      }
      case "lobby":
        res.json(await lobby(cmd.steamid64));
        return;
      case "history":
        res.json(await history(db, cmd.steamid64, cmd.before));
        return;
      case "enter":
        await limit("flip:" + cmd.actor.steamid64, 20, 60);
        res.json(await enter(cmd.actor, cmd.wager));
        return;
      case "cancel":
        res.json(await cancelUnmatched(cmd.game, cmd.operator));
        return;
      case "admin":
        res.json(await flipAdmin());
        return;
      case "ticket":
        res.json(await ticket(cmd.steamid64, cmd.game, cmd.message));
        return;
      case "reply": {
        const replied = await db.query(
          "UPDATE flip_support SET reply=$2,replied=now() WHERE game=$1 AND reply IS NULL",
          [cmd.game, cmd.message],
        );
        if (!replied.rowCount)
          throw new Problem(409, "Request missing or already answered.");
        res.json({ sent: true });
        return;
      }
    }
  }
  const b = input.parse(req.body),
    user = b.steamid64;
  await limit("arena:" + user, 30, 60);
  if (b.op === "verify") {
    if (!C.BOT_MOCK_MODE) throw new Problem(404, "Not found.");
    res.json({ verified: await verifyDemoSelection(user, b.ids) });
    return;
  }
  if (b.op === "stock") {
    const result = await priced(await visibleItems(user));
    if ("message" in result && /private/i.test(result.message ?? ""))
      throw new Problem(403, "Private inventory.");
    const items = result.items.filter((i) => i.tradable === true);
    res.json({
      stock: {
        syncedAt: result.syncedAt,
        source:
          result.provider === "steamwebapi"
            ? "SteamWebAPI USD"
            : result.provider === "seed"
              ? "Demo estimate"
              : "Inventory USD",
        items: items.map((i) => ({
          itemId: i.assetid,
          name: i.name,
          iconUrl: i.iconUrl,
          rarity: "Rust",
          tradable: true,
        })),
        quotes: items
          .filter((i) => i.priceUsd && (!("priceStale" in i) || !i.priceStale))
          .map((i) => ({
            name: i.name,
            cents: Math.round(i.priceUsd! * 100),
            updatedAt: i.priceUpdatedAt ?? result.syncedAt,
          })),
      },
    });
    return;
  }
  const cipher = b.tradeUrl === undefined ? null : seal(b.tradeUrl, user);
  const saved = await tx(async (q) => {
    const { rows } = await q.query(
      `INSERT INTO users(steamid64,display_name,avatar_url,trade_url_cipher) VALUES($1,$2,$3,$4)
 ON CONFLICT(steamid64) DO UPDATE SET display_name=excluded.display_name,avatar_url=excluded.avatar_url,trade_url_cipher=coalesce(excluded.trade_url_cipher,users.trade_url_cipher)
 RETURNING trade_url_cipher IS NOT NULL saved`,
      [user, b.profile.persona || user, b.profile.avatarUrl, cipher],
    );
    if (b.stats && C.BOT_MOCK_MODE)
      await q.query(
        "insert into arena_totals(steamid64,deposited,won) values($1,$2,$3) on conflict(steamid64) do update set deposited=excluded.deposited, won=excluded.won,updated=now() where arena_totals.deposited<=excluded.deposited",
        [user, b.stats.deposited, b.stats.won],
      );
    return rows[0].saved;
  });
  res.json({
    saved,
    ...(!b.stats || !C.BOT_MOCK_MODE
      ? {
          stats: await fundedStats(user),
          mode: C.BOT_MOCK_MODE ? "mock" : "live",
        }
      : {}),
    ready: (await redis.ping()) === "PONG",
  });
};
