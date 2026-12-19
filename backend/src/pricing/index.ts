import { C } from "../config";
import { db, redis } from "../db";
import { seeds, retrySeconds, type Snapshot } from "../inventory";
export interface PriceProvider {
  quotes(names: string[]): Promise<Map<string, number>>;
}
const valid = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= 100000000;
export function cents(raw: unknown) {
  if (typeof raw !== "string") return null;
  const m =
    /^\s*(?:US)?\$\s*((?:\d{1,3}(?:,\d{3})+|\d+))(?:\.(\d{1,2}))?(?:\s*USD)?\s*$/.exec(
      raw,
    );
  if (!m) return null;
  const n =
    Number(m[1].replaceAll(",", "")) * 100 +
    Number((m[2] ?? "").padEnd(2, "0"));
  return valid(n) ? n : null;
}
async function providerData(url: URL, options: RequestInit = {}) {
  const r = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  });
  if (r.status === 429)
    await redis.set(
      "market-pause",
      "1",
      "EX",
      retrySeconds(r.headers.get("retry-after")),
    );
  if (!r.ok) throw Error("Quote unavailable");
  return r.json();
}
export const providers: Record<
  Exclude<typeof C.PRICE_PROVIDER, "steamwebapi">,
  PriceProvider
> = {
  seed: {
    async quotes() {
      return new Map(seeds);
    },
  },
  steam: {
    async quotes([name]) {
      const url = new URL("https://steamcommunity.com/market/priceoverview/");
      url.search = new URLSearchParams({
        appid: "252490",
        market_hash_name: name,
        currency: "1",
      }).toString();
      const data = await providerData(url),
        price = cents(data?.median_price) ?? cents(data?.lowest_price);
      return new Map(data?.success && price ? [[name, price]] : []);
    },
  },
  http: {
    async quotes(names) {
      const data = await providerData(new URL(C.PRICE_URL), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(C.PRICE_KEY ? { Authorization: "Bearer " + C.PRICE_KEY } : {}),
        },
        body: JSON.stringify({ names, currency: "USD", appid: 252490 }),
      });
      if (data?.currency !== "USD" || !data.prices)
        throw Error("Invalid quote format");
      return new Map(
        names
          .filter((n) => valid(data.prices[n]))
          .map((n) => [n, data.prices[n]]),
      );
    },
  },
};
export async function catalog(names: string[]) {
  const source = C.PRICE_PROVIDER;
  if (!names.length) return;
  await db.query(
    "INSERT INTO item_prices(market_hash_name,provider) SELECT DISTINCT unnest($1::text[]),$2 ON CONFLICT(market_hash_name) DO UPDATE SET seen=now(),provider=excluded.provider,price_cents=CASE WHEN item_prices.provider=excluded.provider THEN item_prices.price_cents END,updated_at=CASE WHEN item_prices.provider=excluded.provider THEN item_prices.updated_at END,next_check=CASE WHEN item_prices.provider=excluded.provider THEN item_prices.next_check ELSE now() END WHERE item_prices.seen<now()-interval '10 minutes' OR item_prices.provider<>excluded.provider",
    [names, source],
  );
}
export async function priceTick(provider?: PriceProvider) {
  if (C.PRICE_PROVIDER === "steamwebapi") return;
  provider ??= providers[C.PRICE_PROVIDER];
  if (await redis.exists("market-pause")) return;
  if (
    C.PRICE_PROVIDER === "steam" &&
    !(await redis.set("market-pace", "1", "EX", 5, "NX"))
  )
    return;
  const due = await db.query(
    "WITH due AS (SELECT market_hash_name FROM item_prices WHERE provider=$1 AND next_check<=now() AND seen>now()-interval '48 hours' ORDER BY next_check LIMIT $2 FOR UPDATE SKIP LOCKED) UPDATE item_prices p SET next_check=now()+interval '1 minute' FROM due WHERE p.market_hash_name=due.market_hash_name RETURNING p.market_hash_name",
    [C.PRICE_PROVIDER, C.PRICE_PROVIDER === "steam" ? 1 : 100],
  );
  if (!due.rowCount) return;
  const names: string[] = due.rows.map((r) => r.market_hash_name);
  const quotes = await provider.quotes(names);
  const good = names.filter((name) => valid(quotes.get(name)));
  if (good.length)
    await db.query(
      "UPDATE item_prices p SET price_cents=t.price, updated_at=now(),next_check=now()+interval '15 minutes' FROM unnest($1::text[],$2::integer[]) t(name,price) WHERE p.market_hash_name=t.name AND p.provider=$3",
      [good, good.map((n) => quotes.get(n)), C.PRICE_PROVIDER],
    );
}
export async function seed() {
  if (C.PRICE_PROVIDER !== "seed") return;
  await catalog(seeds.map((s) => s[0]));
  await priceTick();
}
export async function priced(snapshot: Snapshot) {
  if (C.PRICE_PROVIDER === "steamwebapi") {
    const total = snapshot.items.reduce(
      (sum, i) => sum + Math.round((i.priceUsd ?? 0) * 100),
      0,
    );
    return {
      ...snapshot,
      items: snapshot.items.map((i) => ({
        ...i,
        priceStale:
          !!i.priceUpdatedAt &&
          (Date.parse(i.priceUpdatedAt) <= Date.now() - 3600000 ||
            i.priceUpdatedAt > snapshot.syncedAt),
      })),
      totalUsd: total / 100,
      unpriced: snapshot.items.filter((i) => !i.priceUsd).length,
      provider: C.PRICE_PROVIDER,
      currency: "USD",
    };
  }
  const names = snapshot.items.map((i) => i.name);
  await catalog(names);
  const { rows } = await db.query(
    "SELECT market_hash_name,price_cents,updated_at FROM item_prices WHERE provider=$1 AND market_hash_name=ANY($2) AND updated_at>now()-interval '1 hour'",
    [C.PRICE_PROVIDER, names],
  );
  const prices = new Map(rows.map((r) => [r.market_hash_name, r]));
  let total = 0,
    unpriced = 0;
  const items = snapshot.items.map((i) => {
    const q = prices.get(i.name);
    if (q) total += q.price_cents;
    else unpriced++;
    return {
      ...i,
      priceUsd: q ? q.price_cents / 100 : null,
      priceUpdatedAt: q?.updated_at ?? null,
    };
  });
  return {
    items,
    totalUsd: total / 100,
    unpriced,
    syncedAt: snapshot.syncedAt,
    provider: C.PRICE_PROVIDER,
  };
}
