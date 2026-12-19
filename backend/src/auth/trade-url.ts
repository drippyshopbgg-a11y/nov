import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { C, Problem } from "../config";
const base = 76561197960265728n;
export function validateTradeUrl(url: unknown, id: string) {
  const m =
    typeof url === "string" &&
    url.length <= 180 &&
    /^https:\/\/steamcommunity\.com\/tradeoffer\/new\/\?partner=([1-9]\d{0,9})&token=([A-Za-z0-9]+)$/.exec(
      url,
    );
  if (!m || m[0] !== url || BigInt(m[1]) > 4294967295n)
    throw new Problem(
      400,
      "Use the full Steam trade URL with partner and an alphanumeric token.",
    );
  if (String(base + BigInt(m[1])) !== id)
    throw new Problem(400, "This trade URL belongs to another Steam account.");
  return url;
}
const key = Buffer.from(C.TRADE_KEY, "hex");
export function seal(url: string, id: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(id));
  const data = Buffer.concat([
    cipher.update(validateTradeUrl(url, id), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}
export function unseal(blob: string, id: string) {
  const data = Buffer.from(blob, "base64"),
    d = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  d.setAAD(Buffer.from(id));
  d.setAuthTag(data.subarray(12, 28));
  return validateTradeUrl(
    Buffer.concat([d.update(data.subarray(28)), d.final()]).toString(),
    id,
  );
}
