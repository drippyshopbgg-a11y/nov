export type RustItem = {
  appid: number;
  contextid: string;
  assetid: string;
  amount: number;
};
export const rustItem = (assetid: string): RustItem => ({
  appid: 252490,
  contextid: "2",
  amount: 1,
  assetid,
});
export type Direction = "deposit" | "withdrawal";

export function exactAssets(items: unknown[], ids: string[]) {
  if (!ids.length || items.length !== ids.length) return false;
  const expected = new Set(ids);
  return items.every((raw) => {
    const item = raw as Partial<RustItem> | undefined;
    return (
      item?.appid === 252490 &&
      String(item.contextid) === "2" &&
      Number(item.amount) === 1 &&
      typeof item.assetid === "string" &&
      expected.delete(item.assetid)
    );
  });
}

export function matches(
  offer: {
    partner: { getSteamID64(): string };
    itemsToGive: unknown[];
    itemsToReceive: unknown[];
  },
  kind: Direction,
  owner: string,
  ids: string[],
) {
  if (offer.partner.getSteamID64() !== owner) return false;
  return kind === "deposit"
    ? !offer.itemsToGive.length && exactAssets(offer.itemsToReceive, ids)
    : !offer.itemsToReceive.length && exactAssets(offer.itemsToGive, ids);
}

export const active = ["sending", "review", "confirmation", "sent", "escrow"];
const states: Partial<Record<number, string>> = {
  2: "sent",
  4: "countered",
  5: "expired",
  6: "canceled",
  7: "declined",
  8: "failed",
  9: "confirmation",
  10: "canceled",
  11: "escrow",
};
export const statusFor = (state: number, acceptedState: number) =>
  state === acceptedState ? "accepted" : states[state];
