import {arenaService} from "./arena";
import express, { type ErrorRequestHandler } from "express";
import { randomUUID } from "node:crypto";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { ZodError } from "zod";
import { account } from "./account";
import { auth, authenticated } from "./auth";
import { seal } from "./auth/trade-url";
import { C, Problem } from "./config";
import { db, redis, limit } from "./db";
import { visibleItems } from "./inventory";
import { priced } from "./pricing";
import { deposit, view } from "./bot/deposits";
import { withdraw, withdrawable } from "./bot/withdrawals";
export const app = express();
app.set("trust proxy", C.TRUST_PROXY_HOPS);
app.disable("x-powered-by");
app.use(
  helmet({
    referrerPolicy: { policy: "no-referrer" },
    contentSecurityPolicy: {
      directives: {
        "img-src": [
          "'self'",
          "https://community.fastly.steamstatic.com",
          "https://*.steamstatic.com",
          "https://steamstatic.com",
          "https://*.steamwebapi.com",
          "https://steamwebapi.com",
          "https://steamcommunity.com",
          "https://*.steamcommunity.com",
          "https://steamcommunity-a.akamaihd.net",
          "https://steamcdn-a.akamaihd.net",
          "data:",
        ],
        "upgrade-insecure-requests": C.APP_URL.startsWith("https:") ? [] : null,
      },
    },
  }),
);
app.use(cookieParser());
app.use(["/auth", "/api"], (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  if (
    req.method === "POST" &&
    (req.get("origin") !== C.APP_URL || !req.is("application/json"))
  )
    throw new Problem(403, "Invalid origin or content type.");
  next();
});
app.use(express.json({ limit: "10kb" }));
app.post("/internal/arena",arenaService);
app.get("/health", async (req, res) => {
  await db.query("SELECT 1");
  await redis.ping();
  const ready = C.BOT_MOCK_MODE || !!(await redis.exists("bot-up"));
  res.status(ready ? 200 : 503).json({ ready });
});
app.get("/api/config", (_, res) =>
  res.json({
    demo: C.DEMO_LOGIN,
    mock: C.BOT_MOCK_MODE,
    steam: !!C.STEAM_API_KEY,
    bot: C.STEAM_BOT_ID,
    prices: C.PRICE_PROVIDER,
  }),
);
auth(app);
app.use("/api", authenticated, async (req, res, next) => {
  await limit("api:" + res.locals.id, 150, 60);
  next();
});
app.get("/api/user", async (req, res) => {
  const r = await db.query(
    'SELECT steamid64,display_name AS "displayName",avatar_url AS "avatarUrl",trade_url_cipher IS NOT NULL AS "tradeUrlSaved",balance_cents-held_cents AS balance_cents FROM users WHERE steamid64=$1',
    [res.locals.id],
  );
  if (!r.rowCount) throw new Problem(401, "Please sign in again.");
  const { balance_cents, ...p } = r.rows[0];
  res.json({ ...p, balanceUsd: Number(balance_cents) / 100 });
});
app.get("/api/user/account", async (req, res) => {
  res.json(await account(res.locals.id, req.query.before));
});
app.post("/api/user/trade-url", async (req, res) => {
  await limit("url:" + res.locals.id, 10, 60);
  await db.query("UPDATE users SET trade_url_cipher=$1 WHERE steamid64=$2", [
    seal(req.body?.tradeUrl, res.locals.id),
    res.locals.id,
  ]);
  res.json({ saved: true });
});
app.get("/api/inventory", async (req, res) => {
  await limit("get:" + res.locals.id, 30, 60);
  res.json(await priced(await visibleItems(res.locals.id)));
});
app.post("/api/inventory/refresh", async (req, res) => {
  const k = "refresh:" + res.locals.id;
  if (!(await redis.set(k, "1", "EX", 30, "NX")))
    throw new Problem(
      429,
      "Refresh is on cooldown.",
      Math.max(1, await redis.ttl(k)),
    );
  res.json(await priced(await visibleItems(res.locals.id, true)));
});
app.post("/api/trades/deposit", async (req, res) => {
  await limit("deposit:" + res.locals.id, 5, 60);
  if (!C.BOT_MOCK_MODE && !(await redis.exists("bot-up")))
    throw new Problem(503, "Trade bot offline. Please try later.");
  const row = await deposit(
    res.locals.id,
    Array.isArray(req.body) ? req.body : req.body?.assetids,
    req.get("idempotency-key") ?? randomUUID(),
    req.body?.expectedCents,
  );
  res.status(202).json(row);
});
app.get("/api/trades/withdrawable", async (req, res) => {
  res.json(await withdrawable(res.locals.id));
});
app.post("/api/trades/withdraw", async (req, res) => {
  await limit("withdraw:" + res.locals.id, 5, 60);
  if (!C.BOT_MOCK_MODE && !(await redis.exists("bot-up")))
    throw new Problem(503, "Trade bot offline. Please try later.");
  const row = await withdraw(
    res.locals.id,
    Array.isArray(req.body) ? req.body : req.body?.assetids,
    req.get("idempotency-key") ?? randomUUID(),
    req.body?.expectedCents,
  );
  res.status(202).json(row);
});
app.get("/api/trades", async (req, res) => {
  const r = await db.query(
    "SELECT * FROM trade_history WHERE steamid64=$1 ORDER BY created DESC LIMIT 50",
    [res.locals.id],
  );
  res.json(r.rows.map(view));
});
app.get("/api/trades/:id", async (req, res) => {
  const r = await db.query(
    "SELECT * FROM trade_history WHERE steamid64=$1 AND id::text=$2",
    [res.locals.id, req.params.id],
  );
  if (!r.rowCount) throw new Problem(404, "Trade not found.");
  res.json(view(r.rows[0]));
});
app.use((req, res) => {
  res.status(404).json({ error: "Not found." });
});
const errors: ErrorRequestHandler = (e, req, res, _next) => {
  const p =
    e instanceof Problem
      ? e
      : e instanceof ZodError
        ? new Problem(
            400,
            "Use up to 50 distinct asset IDs and a valid request key.",
          )
        : e.type === "entity.parse.failed" || e.type === "entity.too.large"
          ? new Problem(400, "Invalid request body.")
          : new Problem(503, "Service unavailable. Please try again.");
  if (p.retryAfter) res.set("Retry-After", String(p.retryAfter));
  if (p.status >= 500)
    console.error("Service error", req.method, req.path, p.status);
  res.status(p.status).json({ error: p.message, retryAfter: p.retryAfter });
};
app.use(errors);
