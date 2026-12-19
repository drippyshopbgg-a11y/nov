import { randomUUID } from "node:crypto";
import { C, Problem } from "../config";
import { redis, db } from "../db";
import { fetchWebInventory, storeQuotes } from "./steamwebapi";
export const seeds = [
  ["Big Grin", 80099],
  ["Forest Raiders Hoodie", 3290],
  ["Neon Dragon Garage Door", 5525],
  ["Gold Rock", 10779],
  ["Blackout Hoodie", 2470],
  ["Christmas Lights", 11800],
  ["Blackout Pants", 1290],
  ["Desert Raiders Facemask", 5589],
  ["Christmas Jumper", 425],
] as const;
export type Item = {
  assetid: string;
  classid: string;
  instanceid: string;
  name: string;
  iconUrl: string;
  tradable: true;
  priceUsd?: number | null;
  priceUpdatedAt?: string | null;
};
type Raw = Record<string, unknown>;
const digits = (v: unknown) => typeof v === "string" && /^\d{1,20}$/.test(v);
const key = (r: Raw) => String(r.classid) + "_" + String(r.instanceid ?? "0");
const rust = (r: Raw) => String(r.appid ?? 252490) === "252490";
export function normalize(data: Raw): Item[] {
  if (!data || (data.success !== 1 && data.success !== true))
    throw new Problem(502, "Steam returned an invalid inventory.");
  if (
    data.total_inventory_count === 0 &&
    (!data.assets || (Array.isArray(data.assets) && data.assets.length === 0))
  )
    return [];
  if (!Array.isArray(data.assets) || !Array.isArray(data.descriptions))
    throw new Problem(502, "Steam returned an incomplete inventory.");
  const meta = new Map<string, Raw>();
  for (const d of data.descriptions)
    if (d && rust(d) && digits(d.classid)) meta.set(key(d), d);
  const items = new Map<string, Item>();
  for (const a of data.assets) {
    if (
      !a ||
      !rust(a) ||
      String(a.contextid ?? 2) !== "2" ||
      !digits(a.classid) ||
      !digits(a.assetid) ||
      !digits(a.instanceid ?? "0")
    )
      continue;
    const d = meta.get(key(a));
    if (
      !d ||
      d.tradable !== 1 ||
      typeof d.market_hash_name !== "string" ||
      !d.market_hash_name.trim() ||
      d.market_hash_name.length > 256
    )
      continue;
    const path = d.icon_url;
    const iconUrl =
      typeof path === "string" &&
      /^[\w.=/+-]{1,2048}$/.test(path) &&
      !path.includes("..")
        ? "https://community.fastly.steamstatic.com/economy/image/" + path
        : "";
    items.set(a.assetid, {
      assetid: a.assetid,
      classid: a.classid,
      instanceid: a.instanceid ?? "0",
      name: d.market_hash_name,
      tradable: true,
      iconUrl,
    });
  }
  return [...items.values()];
}
export function retrySeconds(h: string | null) {
  const n =
    h && /^\d+$/.test(h)
      ? Number(h)
      : Math.ceil((Date.parse(h || "") - Date.now()) / 1000);
  return Math.max(60, Number.isFinite(n) ? Math.min(86400, n) : 60);
}
export async function fetchItems(
  id: string,
  request: typeof fetch = fetch,
): Promise<Item[]> {
  if (!/^\d{17}$/.test(id)) throw new Problem(400, "Invalid Steam ID.");
  if (C.INVENTORY_PROVIDER === "steamwebapi")
    return (await fetchWebInventory(id, false, request)).items;
  const gateway = C.INVENTORY_PROVIDER === "gateway";
  const url = new URL(
    gateway
      ? C.INVENTORY_GATEWAY_URL
      : "https://steamcommunity.com/inventory/" + id + "/252490/2",
  );
  url.searchParams.set("l", "english");
  url.searchParams.set("count", "500");
  const headers: Record<string, string> = { Accept: "application/json" };
  if (gateway) {
    for (const [k, v] of Object.entries({
      steamid64: id,
      appid: "252490",
      contextid: "2",
    }))
      url.searchParams.set(k, v);
    if (C.INVENTORY_GATEWAY_KEY)
      headers.Authorization = "Bearer " + C.INVENTORY_GATEWAY_KEY;
  }
  const result = new Map<string, Item>(),
    seen = new Set<string>(),
    signal = AbortSignal.timeout(14000);
  for (let n = 0; n < 20; n++) {
    const r = await request(url, { headers, signal, redirect: "error" });
    if (r.status === 403 || r.status === 401)
      throw new Problem(
        403,
        "Inventory access denied. Check Steam inventory privacy or provider access.",
      );
    if (r.status === 429)
      throw new Problem(
        429,
        "Inventory provider rate limited this server.",
        retrySeconds(r.headers.get("retry-after")),
      );
    if (!r.ok)
      throw new Problem(502, "Steam inventory is temporarily unavailable.");
    const page = await r.json();
    if (
      page === null ||
      (page.success === 2 && /private/i.test(String(page.Error)))
    )
      throw new Problem(403, "Set your Steam inventory to Public.");
    for (const i of normalize(page)) result.set(i.assetid, i);
    if (!page.more_items) return [...result.values()];
    if (!digits(page.last_assetid) || seen.has(page.last_assetid)) break;
    seen.add(page.last_assetid);
    url.searchParams.set("start_assetid", page.last_assetid);
  }
  throw new Problem(
    502,
    "Inventory pagination incomplete. No partial items saved.",
  );
}
export const cacheKey = (id: string) => "inventory:" + id;
export type Snapshot = { items: Item[]; syncedAt: string; message?: string };
export async function inventory(id: string, fresh = false): Promise<Snapshot> {
  const key = cacheKey(id);
  if (!fresh) {
    const cached = await redis.get(key);
    if (cached) return JSON.parse(cached) as Snapshot;
  }
  const pause = await redis.ttl("inventory-pause");
  if (pause > 0)
    throw new Problem(429, "Steam is limiting inventory requests.", pause);
  const lease = randomUUID();
  if (!(await redis.set(key + ":lock", lease, "EX", 25, "NX")))
    throw new Problem(429, "Inventory refresh in progress.", 3);
  try {
    const web =
      C.INVENTORY_PROVIDER === "steamwebapi"
        ? await fetchWebInventory(id, fresh)
        : null;
    const items: Item[] =
      web?.items ??
      (C.INVENTORY_PROVIDER === "fixture"
        ? seeds.map(([name], i) => ({
            assetid: String(900001 + i),
            classid: String(1000 + i),
            instanceid: "0",
            name,
            iconUrl: "/skins.webp#" + i,
            tradable: true,
          }))
        : await fetchItems(id));
    const out: Snapshot = {
      items,
      syncedAt: new Date().toISOString(),
      ...(web?.message ? { message: web.message } : {}),
    };
    if (web) await storeQuotes(items, out.syncedAt);
    await redis.set(key, JSON.stringify(out), "EX", 180);
    return out;
  } catch (e) {
    if (e instanceof Problem && e.status === 429)
      await redis.set("inventory-pause", "1", "EX", e.retryAfter ?? 60);
    if (e instanceof Problem && [403, 404].includes(e.status))
      await redis.del(key);
    if (e instanceof Problem) throw e;
    throw new Problem(502, "Inventory provider unavailable. Please try again.");
  } finally {
    await redis.eval(
      "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end",
      1,
      key + ":lock",
      lease,
    );
  }
}
export async function visibleItems(id: string, fresh = false) {
  const snapshot = await inventory(id, fresh);
  const held = await db.query(
    "SELECT assetid FROM deposit_items WHERE reserved AND assetid=ANY($1::text[])",
    [snapshot.items.map((i) => i.assetid)],
  );
  const locked = new Set(held.rows.map((r) => r.assetid));
  return {
    ...snapshot,
    items: snapshot.items.filter((i) => !locked.has(i.assetid)),
  };
}
