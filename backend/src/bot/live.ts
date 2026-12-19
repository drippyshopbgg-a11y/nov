import SteamUser from "steam-user";
import SteamCommunity from "steamcommunity";
import SteamTotp from "steam-totp";
import { C, botSecrets, delay } from "../config";
import { db, redis } from "../db";
import { TradeManager, type Manager, steamCall } from "./steam";
import { bindOffers, restorePoll } from "./events";
import { confirm, dispatch } from "./transfers";
export { TradeManager, type Manager } from "./steam";
export { handle, dispatch } from "./transfers";

type Secrets = ReturnType<typeof botSecrets>;
type CookieJar = Pick<SteamCommunity, "setCookies">;
export async function installSession(
  manager: Manager,
  community: CookieJar,
  cookies: string[],
  account: string | undefined,
  botId: string,
  key: string,
) {
  if (!account || account !== botId) throw Error("Steam account mismatch");
  // setCookies resolves the account's own API key in API-key mode.
  // Suppress automatic polling until both the web identity and key match.
  manager.pollInterval = -1;
  community.setCookies(cookies);
  await steamCall<void>((done) => manager.setCookies(cookies, done));
  if (
    manager.steamID?.getSteamID64() !== botId ||
    !manager.apiKey ||
    manager.apiKey.toLowerCase() !== key.toLowerCase()
  )
    throw Error("Steam session mismatch");
}
async function tick(
  manager: Manager,
  community: SteamCommunity,
  secret: string,
  ready: () => boolean,
) {
  await redis.set("bot-up", "1", "EX", 35);
  for (const kind of ["deposit", "withdrawal"] as const) {
    if (!ready()) return;
    await dispatch(manager, kind, ready);
  }
  const pending = await db.query(
    "SELECT offer_id FROM trade_history WHERE status='confirmation' AND offer_id IS NOT NULL ORDER BY updated LIMIT 50",
  );
  for (const { offer_id: id } of pending.rows) {
    if (!ready()) return;
    if (await redis.set("confirm:" + id, "1", "EX", 60, "NX")) {
      try {
        await confirm(manager, community, secret, id, ready);
      } catch {
        console.error("Mobile confirmation deferred");
      }
    }
  }
}
async function session(secrets: Secrets) {
  const botId = C.STEAM_BOT_ID;
  const pollData = await restorePoll(botId);
  const client = new SteamUser({ autoRelogin: false, dataDirectory: null });
  const community = new SteamCommunity();
  const manager = new TradeManager({
    community,
    useAccessToken: false,
    pollInterval: -1,
    dataDirectory: null,
    pollData,
  });
  let ready = false,
    stopped = false,
    failures = 0,
    generation = 0,
    deadline = Date.now() + 90000;
  let installing = Promise.resolve();
  const usable = () => ready && !stopped;
  const drain = bindOffers(manager, botId, usable);
  function pause() {
    manager.pollInterval = -1;
    if (ready) void redis.del("bot-up").catch(() => {});
    ready = false;
    deadline = Date.now() + 60000;
  }
  function stop() {
    stopped = true;
    pause();
  }
  function refresh() {
    if (!usable()) return;
    pause();
    try {
      client.webLogOn();
    } catch {
      stop();
    }
  }
  client.on("error", stop);
  client.on("steamGuard", stop);
  client.on("disconnected", stop);
  community.on("sessionExpired", refresh);
  manager.on("sessionExpired", refresh);
  manager.on("error", stop);
  manager.on("pollFailure", () => {
    if (++failures >= 3) stop();
  });
  manager.on("pollSuccess", () => {
    failures = 0;
  });
  client.on("webSession", (_sessionId, cookies) => {
    if (stopped) return;
    pause();
    const version = ++generation;
    installing = installing
      .then(async () => {
        if (stopped || version !== generation) return;
        await installSession(
          manager,
          community,
          cookies,
          client.steamID?.getSteamID64(),
          botId,
          secrets.STEAM_API_KEY,
        );
        if (stopped || version !== generation) return;
        ready = true;
        manager.pollInterval = C.BOT_POLL_INTERVAL_MS;
        manager.doPoll(true);
      })
      .catch(stop);
  });
  try {
    client.logOn({
      accountName: secrets.BOT_USERNAME,
      password: secrets.BOT_PASSWORD,
      twoFactorCode: SteamTotp.generateAuthCode(secrets.BOT_SHARED_SECRET),
    });
    let maintenance = 0;
    while (!stopped) {
      if (!ready && Date.now() > deadline) break;
      if (usable())
        try {
          if (Date.now() > maintenance) {
            for (const table of ["deposits", "withdrawals"])
              await db.query(
                `UPDATE ${table} SET status='review',updated=now() WHERE status='sending' AND updated<now()-interval '2 minutes'`,
              );
            maintenance = Date.now() + 60000;
          }
          await tick(manager, community, secrets.BOT_IDENTITY_SECRET, usable);
        } catch {
          console.error("Trade processing deferred");
        }
      await delay(2000);
    }
  } finally {
    stop();
    await redis.del("bot-up").catch(() => {});
    await Promise.all([drain(), installing]);
    manager.shutdown();
    client.logOff();
  }
}
export function reconnectDelay(failures: number) {
  return (
    Math.min(300000, 5000 * 2 ** Math.min(failures, 6)) +
    Math.floor(Math.random() * 1000)
  );
}
export async function live() {
  if (C.BOT_MOCK_MODE) throw Error("Mock mode enabled");
  const secrets = botSecrets();
  const conn = await db.connect();
  if (
    !(await conn.query("SELECT pg_try_advisory_lock(252490,2) AS leader"))
      .rows[0].leader
  ) {
    conn.release();
    throw Error("Bot worker already running");
  }
  conn.on("error", () => process.exit(1));
  let failures = 0;
  for (;;) {
    const start = Date.now();
    try {
      await session(secrets);
    } catch {
      /* Never log Steam errors or cookies. */
    }
    if (Date.now() - start > 300000) failures = 0;
    console.error("Steam session unavailable. Retrying with backoff.");
    await delay(reconnectDelay(failures++));
  }
}
