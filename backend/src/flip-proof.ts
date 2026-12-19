// Shared by Node and the browser. No environment reads or server dependencies.
export type FlipItem = {
  id: string;
  itemId: string;
  price: number;
  asof: number;
  kind: number;
  name: string;
  iconUrl: string;
  source: string;
  rarity: string;
};
export type FlipEntry = {
  id: string;
  name: string;
  avatar: number;
  avatarUrl?: string;
  side: string;
  amount: number;
  nonce: string;
  items: FlipItem[];
};
export async function hashText(value: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
export function feeInCents(pot: number, bps: number) {
  return Math.min(pot - 1, Math.floor((pot * bps + 5000) / 10000));
}
type DrawEntry = Pick<FlipEntry, "id" | "amount" | "side" | "nonce"> & {
  items: { id: string; price: number }[];
};
export async function fundedDraw(
  seed: string,
  id: string,
  bps: number,
  entries: DrawEntry[],
) {
  const pot = entries.reduce((s, e) => s + e.amount, 0);
  if (
    !Number.isSafeInteger(pot) ||
    pot < 2 ||
    pot > 4_000_000_000 ||
    entries.length !== 2
  )
    throw Error("Invalid pot");
  // Hash ordered immutable gameplay fields. Exclude mutable display metadata.
  const input = entries.map((e) => [
    e.id,
    e.side,
    e.nonce,
    e.amount,
    e.items.map((i) => [i.id, i.price]),
  ]);
  const space = 2 ** 48,
    limit = space - (space % pot);
  for (let counter = 0; ; counter++) {
    const hash = await hashText(
      JSON.stringify(["rustyball-pg-1", seed, id, bps, input, counter]),
    );
    const n = parseInt(hash.slice(0, 12), 16);
    if (n < limit) {
      const ticket = n % pot;
      return {
        ticket,
        winner: entries[Number(ticket >= entries[0].amount)].id,
      };
    }
  }
}
