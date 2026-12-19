import dotenv from "dotenv";
import { z } from "zod";
dotenv.config({ quiet: true });
const bool = z.enum(["true", "false"]).transform((v) => v === "true");
const cfg = z
  .object({
    NODE_ENV: z
      .enum(["production", "development", "test"])
      .default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    APP_URL: z.url(),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    JWT_SECRET: z.string().min(32),
    TRADE_KEY: z.string().regex(/^[0-9a-f]{64}$/i),
    STEAM_API_KEY: z.string().default(""),
    BOT_MOCK_MODE: bool.default(true),
    COINFLIP_FEE_BPS: z.coerce.number().int().min(0).max(9999).default(500),
    BOT_POLL_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(300000)
      .default(30000),
    DEMO_LOGIN: bool,
    INVENTORY_PROVIDER: z
      .enum(["steam", "gateway", "fixture", "steamwebapi"])
      .default("steam"),
    STEAMWEBAPI_KEY: z.string().trim().default(""),
    STEAMWEBAPI_BASE_URL: z.string().default("https://www.steamwebapi.com"),
    INVENTORY_GATEWAY_URL: z.string().default(""),
    INVENTORY_GATEWAY_KEY: z.string().default(""),
    PRICE_PROVIDER: z.enum(["seed", "steam", "http"]).default("seed"),
    PRICE_URL: z.string().default(""),
    PRICE_KEY: z.string().default(""),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
    STEAM_BOT_ID: z.string().default(""),
  })
  .parse(process.env);
// A demo identity is synthetic. Never request its inventory from a paid API.
export function resolveProviders(
  settings: Pick<
    typeof cfg,
    "DEMO_LOGIN" | "STEAMWEBAPI_KEY" | "INVENTORY_PROVIDER" | "PRICE_PROVIDER"
  >,
) {
  const { INVENTORY_PROVIDER, PRICE_PROVIDER } = settings;
  if (INVENTORY_PROVIDER !== "steamwebapi")
    return { INVENTORY_PROVIDER, PRICE_PROVIDER };
  if (settings.DEMO_LOGIN)
    return { INVENTORY_PROVIDER: "fixture", PRICE_PROVIDER: "seed" } as const;
  if (!settings.STEAMWEBAPI_KEY.trim())
    return {
      INVENTORY_PROVIDER: "steam",
      PRICE_PROVIDER: PRICE_PROVIDER === "seed" ? "steam" : PRICE_PROVIDER,
    } as const;
  return {
    INVENTORY_PROVIDER: "steamwebapi",
    PRICE_PROVIDER: "steamwebapi",
  } as const;
}
export const C = { ...cfg, ...resolveProviders(cfg) };
if (C.INVENTORY_PROVIDER === "steamwebapi") {
  // Reject credentials, paths, queries and insecure origins before adding the API key.
  const base = URL.parse(C.STEAMWEBAPI_BASE_URL);
  if (
    !base ||
    base.protocol !== "https:" ||
    base.origin !== C.STEAMWEBAPI_BASE_URL.replace(/\/$/, "")
  )
    throw Error("Set STEAMWEBAPI_BASE_URL to an HTTPS origin.");
}
export const prod = C.NODE_ENV === "production";
const site = new URL(C.APP_URL);
if (
  site.origin !== C.APP_URL ||
  ((!["localhost", "127.0.0.1"].includes(site.hostname) || prod) &&
    site.protocol !== "https:")
)
  throw Error("Use an HTTPS origin without a trailing slash");
if (
  (prod || !C.BOT_MOCK_MODE) &&
  (C.DEMO_LOGIN ||
    C.INVENTORY_PROVIDER === "fixture" ||
    C.PRICE_PROVIDER === "seed")
)
  throw Error("Disable demo login, fixtures and seed pricing");
if (!C.BOT_MOCK_MODE && (!prod || !/^7656\d{13}$/.test(C.STEAM_BOT_ID)))
  throw Error("Live bot requires production and STEAM_BOT_ID");
if (!C.DEMO_LOGIN && !C.STEAM_API_KEY) throw Error("Set STEAM_API_KEY");
if (
  C.DEMO_LOGIN &&
  (!["127.0.0.1", "localhost"].includes(site.hostname) ||
    C.INVENTORY_PROVIDER !== "fixture")
)
  throw Error("Demo login requires local fixtures");
for (const url of [
  C.INVENTORY_PROVIDER === "gateway" ? C.INVENTORY_GATEWAY_URL : null,
  C.PRICE_PROVIDER === "http" ? C.PRICE_URL : null,
]) {
  if (
    url !== null &&
    (!url.startsWith("https://") ||
      new URL(url).username ||
      new URL(url).password)
  )
    throw Error("Provide an HTTPS provider URL");
}
export const scope = C.BOT_MOCK_MODE
  ? C.DEMO_LOGIN
    ? "demo"
    : "mock"
  : "live:" + C.STEAM_BOT_ID;
export const prefix =
  (C.NODE_ENV === "test" ? "test:" + process.pid + ":" : "") +
  "rb:" +
  scope +
  ":" +
  C.INVENTORY_PROVIDER +
  ":" +
  C.PRICE_PROVIDER +
  ":";
export class Problem extends Error {
  constructor(
    public status: number,
    message: string,
    public retryAfter?: number,
  ) {
    super(message);
  }
}
export const delay = (n: number) => new Promise<void>((r) => setTimeout(r, n));

// Read login credentials only in the live worker. Never serialize validation errors.
export function botSecrets(env: NodeJS.ProcessEnv = process.env) {
  const required = z.string().min(1);
  const result = z
    .object({
      BOT_USERNAME: required,
      BOT_PASSWORD: required,
      BOT_SHARED_SECRET: required,
      BOT_IDENTITY_SECRET: required,
      STEAM_API_KEY: z.string().regex(/^[a-f0-9]{32}$/i),
    })
    .safeParse(env);
  if (!result.success)
    throw Error("Missing or invalid Steam worker credentials.");
  return result.data;
}
