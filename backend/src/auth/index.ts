import { randomBytes, randomUUID } from "node:crypto";
import type { Express, RequestHandler, Response } from "express";
import passport from "passport";
import SteamStrategy from "passport-steam";
import jwt from "jsonwebtoken";
import { C, Problem, scope } from "../config";
import { db, limit, redis } from "../db";
const secure = C.APP_URL.startsWith("https:");
const opts = { secure, httpOnly: true, sameSite: "lax" as const, path: "/" };
const cookie = secure ? "__Host-rb" : "rb",
  flow = cookie + "_state",
  confirmation = cookie + "_agreement",
  ttl = 60 * 60 * 12;
const callback = (state: string) =>
  C.APP_URL + "/auth/steam/return?state=" + state;
const ns = "http://specs.openid.net/auth/2.0";
const op = "https://steamcommunity.com/openid/login";
const key = () => randomBytes(32).toString("hex");
const audience = "rustyball:" + scope;
const demoId = "76561197960265729";
async function login(res: Response, id: string, name: string, avatar: string) {
  await db.query(
    "INSERT INTO users(steamid64,display_name,avatar_url) VALUES($1,$2,$3) ON CONFLICT(steamid64) DO UPDATE SET display_name=EXCLUDED.display_name,avatar_url=EXCLUDED.avatar_url",
    [id, name, avatar],
  );
  const jti = randomUUID();
  const token = jwt.sign({ sub: id, jti }, C.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: ttl,
    audience,
    issuer: C.APP_URL,
  });
  await redis.set("session:" + jti, id, "EX", ttl);
  res.cookie(cookie, token, { ...opts, maxAge: ttl * 1000 });
}
export const authenticated: RequestHandler = async (req, res, next) => {
  let sub: string | undefined, jti: string | undefined;
  try {
    const claims = jwt.verify(req.cookies[cookie], C.JWT_SECRET, {
      algorithms: ["HS256"],
      audience,
      issuer: C.APP_URL,
    });
    if (typeof claims === "object") {
      sub = claims.sub;
      jti = claims.jti;
    }
  } catch {}
  if (!sub || !jti || (await redis.get("session:" + jti)) !== sub)
    throw new Problem(401, "Sign in to Steam to continue.");
  res.locals.id = sub;
  res.locals.jti = jti;
  next();
};
function strategy(state: string) {
  const p = new passport.Passport();
  // Only use Passport for assertion verification. Fetch profile over HTTPS ourselves.
  const options = {
    returnURL: callback(state),
    realm: C.APP_URL + "/",
    apiKey: "",
    profile: false,
  };
  p.use(
    new SteamStrategy(options, (identifier, _profile, done) =>
      done(null, { identifier }),
    ),
  );
  return p;
}
export function validAssertion(s: URLSearchParams, state: string) {
  const get = (k: string) => s.get("openid." + k) ?? "";
  const fields = get("signed").split(",");
  const nonce = get("response_nonce");
  return (
    /^[a-f0-9]{64}$/.test(state) &&
    s.get("state") === state &&
    [...s.keys()].every(
      (k) =>
        s.getAll(k).length === 1 &&
        (k === "state" || /^openid\.[a-z_]+$/.test(k)),
    ) &&
    get("mode") === "id_res" &&
    get("ns") === ns &&
    get("op_endpoint") === op &&
    get("return_to") === callback(state) &&
    get("identity") === get("claimed_id") &&
    /^https:\/\/steamcommunity\.com\/openid\/id\/7656\d{13}$/.test(
      get("identity"),
    ) &&
    [
      "op_endpoint",
      "claimed_id",
      "identity",
      "return_to",
      "response_nonce",
      "assoc_handle",
    ].every((k) => fields.includes(k) && get(k)) &&
    !!get("sig") &&
    nonce.length < 256 &&
    Math.abs(Date.parse(nonce.slice(0, 20)) - Date.now()) < 300000
  );
}
async function steamProfile(id: string) {
  const url = new URL(
    "https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/",
  );
  url.searchParams.set("key", C.STEAM_API_KEY);
  url.searchParams.set("steamids", id);
  const r = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  });
  if (!r.ok) throw Error("Profile lookup");
  const p = (await r.json()).response?.players?.[0];
  if (
    p?.steamid !== id ||
    typeof p.personaname !== "string" ||
    !p.personaname.trim() ||
    !/^https:\/\/avatars(?:\.[a-z0-9-]+)?\.steamstatic\.com\//.test(
      p.avatarfull,
    )
  )
    throw Error("Invalid profile");
  return p;
}
export function auth(app: Express) {
  app.use(passport.initialize());
  app.use("/auth", async (req, res, next) => {
    await limit("auth:" + req.ip, 20, 60);
    next();
  });
  // Same-origin JSON POST records an explicit acknowledgement. A Steam
  // navigation consumes one short-lived permit before starting OpenID.
  const agreed: RequestHandler = (req, _res, next) => {
    if (req.body?.agreed !== true)
      throw new Problem(
        403,
        "Confirm the age and terms notice before signing in.",
      );
    next();
  };
  app.post("/auth/confirm", agreed, async (_req, res) => {
    if (!C.STEAM_API_KEY)
      throw new Problem(503, "Configure Steam login first.");
    const permit = key();
    await redis.set("agreement:" + permit, "1", "EX", 60);
    res.cookie(confirmation, permit, {
      ...opts,
      sameSite: "strict",
      maxAge: 60000,
    });
    res.sendStatus(204);
  });
  if (C.DEMO_LOGIN)
    app.post("/auth/demo", agreed, async (req, res) => {
      await login(res, demoId, "Frost Scout", "/C.webp");
      res.json({ ok: true });
    });
  app.get("/auth/steam", async (req, res, next) => {
    if (!C.STEAM_API_KEY)
      throw new Problem(503, "Configure Steam login first.");
    if (req.originalUrl !== "/auth/steam" || req.body)
      throw new Problem(400, "Invalid login request");
    const permit = req.cookies[confirmation];
    res.clearCookie(confirmation, { ...opts, sameSite: "strict" });
    if (
      typeof permit !== "string" ||
      !/^[a-f0-9]{64}$/.test(permit) ||
      !(await redis.getdel("agreement:" + permit))
    )
      return res.redirect("/?login=confirm");
    const state = key();
    await redis.set("state:" + state, "1", "EX", 300);
    res.cookie(flow, state, { ...opts, maxAge: 300000 });
    strategy(state).authenticate("steam", { session: false })(req, res, next);
  });
  app.get("/auth/steam/return", async (req, res, next) => {
    const state = String(req.cookies[flow] ?? ""),
      s = new URL(req.originalUrl, C.APP_URL).searchParams;
    res.clearCookie(flow, opts);
    const fail = () => res.redirect("/?login=failed");
    if (!validAssertion(s, state) || !(await redis.getdel("state:" + state)))
      return fail();
    strategy(state).authenticate(
      "steam",
      { session: false },
      (err: unknown, user: { identifier: string } | false) => {
        void (async () => {
          if (err || !user || user.identifier !== s.get("openid.claimed_id"))
            return fail();
          const id = user.identifier.split("/").pop()!;
          if (
            id === C.STEAM_BOT_ID ||
            !(await redis.set(
              "nonce:" + s.get("openid.response_nonce"),
              "1",
              "EX",
              600,
              "NX",
            ))
          )
            return fail();
          const p = await steamProfile(id);
          await login(res, id, p.personaname, p.avatarfull);
          res.redirect("/");
        })().catch(() => fail());
      },
    )(req, res, next);
  });
  app.post("/auth/logout", authenticated, async (req, res) => {
    await redis.del("session:" + res.locals.jti);
    res.clearCookie(cookie, opts);
    res.status(204).end();
  });
}
