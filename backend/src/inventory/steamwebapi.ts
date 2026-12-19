import { C, Problem } from "../config";
import type { Item } from "./index";
import { db } from "../db";
type Row = Record<string, unknown>;
const record = (value: unknown): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const digits = (value: unknown) =>
  typeof value === "string" && /^\d{1,20}$/.test(value)
    ? value
    : typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? String(value)
      : null;

function usd(value: unknown) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const match = /^(\d{1,7})(?:\.(\d+))?$/.exec(String(value).trim());
  if (!match) return null;
  const fraction = (match[2] ?? "").padEnd(3, "0");
  const cents =
    Number(match[1]) * 100 +
    Number(fraction.slice(0, 2)) +
    (Number(fraction[2]) >= 5 ? 1 : 0);
  return cents > 0 && cents <= 100000000 ? cents / 100 : null;
}
// SteamWebAPI date objects may contain SQL-style fractional seconds without a zone.
function quoteDate(value: unknown) {
  if (!record(value) || typeof value.date !== "string") return null;
  const date = value.date.trim().replace(" ", "T");
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?$/i.test(
      date,
    )
  )
    return null;
  const zone = /(Z|[+-]\d\d:?\d\d)$/i.test(date) ? "" : "Z";
  const stamp = Date.parse(date + zone);
  return Number.isFinite(stamp) ? new Date(stamp).toISOString() : null;
}
const temporary = () =>
  new Problem(
    503,
    "SteamWebAPI inventory is temporarily unavailable. Please try again later.",
  );
function imageURL(value: unknown) {
  if (typeof value !== "string" || value.length > 4096) return "";
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port
  )
    return "";
  if (
    !/(^|\.)(steamwebapi\.com|steamstatic\.com|steamcommunity\.com)$/.test(
      url.hostname,
    ) &&
    !["steamcommunity-a.akamaihd.net", "steamcdn-a.akamaihd.net"].includes(
      url.hostname,
    )
  )
    return "";
  if (url.searchParams.has("key")) return "";
  return url.href;
}
function item(raw: unknown): Item | null {
  if (!record(raw)) throw temporary();
  if (raw.tradable !== true && raw.tradable !== 1 && raw.tradable !== "1")
    return null;
  if (
    String(raw.appid ?? 252490) !== "252490" ||
    String(raw.contextid ?? 2) !== "2"
  )
    return null;
  const assetid = digits(raw.assetid),
    classid = digits(raw.classid),
    instanceid = digits(raw.instanceid ?? 0);
  const name = raw.markethashname;
  if (
    !assetid ||
    assetid === "0" ||
    !classid ||
    !instanceid ||
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 256
  )
    return null;
  const priceUsd =
    String(raw.currency ?? "USD").toUpperCase() === "USD"
      ? (usd(raw.pricesafe) ?? usd(raw.pricelatest) ?? usd(raw.pricereal))
      : null;
  const mapped = {
    assetid,
    classid,
    instanceid,
    name,
    iconUrl: imageURL(raw.image),
    tradable: true as const,
    priceUsd,
    priceUpdatedAt: quoteDate(raw.priceupdatedat),
  };
  // Never forward an echoed credential, even in a successful provider response.
  const key = C.STEAMWEBAPI_KEY;
  if (
    [name, mapped.iconUrl].some(
      (value) => value.includes(key) || value.includes(encodeURIComponent(key)),
    )
  )
    throw temporary();
  return mapped;
}
function errorCode(body: unknown) {
  if (!record(body) || !body.error || body.error === "0") return 0;
  const e = record(body.error) ? body.error : {};
  for (const value of [
    e.code,
    e.status,
    e.status_code,
    e.error_code,
    body.errorcode,
    body.error_code,
    body.status_code,
    body.statusCode,
    body.status,
    body.code,
    body.error,
  ]) {
    if (/^[45]\d\d$/.test(String(value))) return Number(value);
  }
  const message = String(e.message ?? body.message ?? body.error);
  const code = message.match(/^\s*(?:error\s*)?([45]\d\d)\b/i);
  if (code) return Number(code[1]);
  if (/private inventory|inventory (?:is )?private/i.test(message)) return 403;
  if (/profile not found/i.test(message)) return 404;
  if (/no trade?able items/i.test(message)) return 411;
  if (/no items/i.test(message)) return 410;
  return 502;
}
function parseJSON(text: string): unknown {
  // Node 24 exposes the original number token. Preserve 64-bit IDs before JS rounds them.
  return JSON.parse(
    text,
    (k: string, value: unknown, context?: { source?: string }) =>
      typeof value === "number" &&
      ["assetid", "classid", "instanceid"].includes(k)
        ? (context?.source ?? value)
        : value,
  );
}
export type WebResult = { items: Item[]; message?: string };
export async function fetchWebInventory(
  id: string,
  fresh: boolean,
  request: typeof fetch = fetch,
): Promise<WebResult> {
  if (!/^\d{17}$/.test(id)) throw new Problem(400, "Invalid Steam ID.");
  if (!C.STEAMWEBAPI_KEY) throw temporary();
  const items = new Map<string, Item>(),
    seen = new Set<string>();
  const signal = AbortSignal.timeout(19000);
  let cursor: string | null = null;
  for (;;) {
    // Do not let fetch errors, redirects, raw bodies or exception causes carrying a URL escape.
    let response: Response, body: unknown;
    try {
      const url = new URL("/steam/api/inventory", C.STEAMWEBAPI_BASE_URL);
      url.search = new URLSearchParams({
        key: C.STEAMWEBAPI_KEY,
        steam_id: id,
        game: "rust",
        parse: "1",
        currency: "USD",
        production: "1",
      }).toString();
      if (fresh) url.searchParams.set("no_cache", "1");
      if (cursor) url.searchParams.set("start_assetid", cursor);
      response = await request(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal,
        redirect: "error",
      });
      if (response.ok) body = parseJSON(await response.text());
      else await response.body?.cancel().catch(() => {});
    } catch {
      throw temporary();
    }
    const code = response.ok ? errorCode(body) : response.status;
    if (code === 403)
      return {
        items: [],
        message:
          "Your Steam inventory is private. Set Inventory to Public and refresh.",
      };
    if (code === 404) throw new Problem(404, "Steam profile not found.");
    if (code === 410 || code === 411) {
      return {
        items: [],
        message:
          code === 410
            ? "No Rust items found."
            : "No tradable Rust items found.",
      };
    }
    if (code === 429) {
      const hint = response.headers.get("retry-after");
      const seconds =
        hint && /^\d+$/.test(hint)
          ? Number(hint)
          : Math.ceil((Date.parse(hint ?? "") - Date.now()) / 1000);
      throw new Problem(
        429,
        "SteamWebAPI is temporarily rate limited.",
        Math.max(60, Math.min(86400, seconds || 60)),
      );
    }
    if (code) throw temporary();
    const list = Array.isArray(body)
      ? body
      : record(body)
        ? (body.items ?? body.data)
        : null;
    if (!Array.isArray(list)) throw temporary();
    for (const row of list) {
      const parsed = item(row);
      if (parsed) items.set(parsed.assetid, parsed);
    }
    cursor = response.headers.get("last_assetid");
    if (cursor === null) return { items: [...items.values()] };
    if (!digits(cursor) || seen.has(cursor) || signal.aborted)
      throw temporary();
    seen.add(cursor);
  }
}
// A complete response is required before writing any quotes. Newer observations win.
export async function storeQuotes(items: Item[], syncedAt: string) {
  const prices = new Map<string, { cents: number; stamp: string }>();
  for (const i of items) {
    if (!i.priceUsd) continue;
    const stamp = i.priceUpdatedAt ?? syncedAt;
    if (stamp > syncedAt) continue;
    const prev = prices.get(i.name);
    if (!prev || stamp > prev.stamp)
      prices.set(i.name, { cents: Math.round(i.priceUsd * 100), stamp });
  }
  if (!prices.size) return;
  const names = [...prices.keys()].sort();
  await db.query(
    "INSERT INTO item_prices(market_hash_name,price_cents,updated_at,provider) " +
      "SELECT name,cents,stamp,'steamwebapi' FROM unnest($1::text[],$2::integer[],$3::timestamptz[]) t(name,cents,stamp) ORDER BY name " +
      "ON CONFLICT(market_hash_name) DO UPDATE SET provider=excluded.provider,price_cents=excluded.price_cents,updated_at=excluded.updated_at,seen=now() " +
      "WHERE item_prices.provider<>'steamwebapi' OR item_prices.updated_at IS NULL OR item_prices.updated_at<=excluded.updated_at",
    [
      names,
      names.map((n) => prices.get(n)!.cents),
      names.map((n) => prices.get(n)!.stamp),
    ],
  );
}
