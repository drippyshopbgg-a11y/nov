import type { EventEmitter } from "node:events";
import SteamManager from "steam-tradeoffer-manager";
import type { SentOffer } from "./deposits";
import type { RustItem } from "./offers";

// The SDK's raw trade-status response uses decimal strings for 64-bit IDs.
// Keep the SDK adapter narrow. No currency, item stack or non-Rust trades.
export type ExchangeItem = RustItem & {
  new_assetid?: string;
  new_contextid?: string;
};
export type Offer = SentOffer & {
  getExchangeDetails?(
    cb: (
      error: Error | null,
      status: number,
      started: Date,
      received: ExchangeItem[],
      given: ExchangeItem[],
    ) => void,
  ): void;
  decline?(cb: (error: Error | null) => void): void;
};
export type Draft = Offer & {
  addMyItems(items: RustItem[]): number;
  addTheirItems(items: RustItem[]): number;
  setMessage(text: string): void;
  send(cb: (error: Error | null, status: string) => void): void;
};
export type Confirmer = {
  acceptConfirmationForObject(
    secret: string,
    id: string,
    cb: (error: Error | null) => void,
  ): void;
};
export type Manager = EventEmitter &
  Pick<SteamManager, "pollInterval" | "steamID" | "apiKey" | "shutdown"> & {
    doPoll(full?: boolean): void;
    setCookies(cookies: string[], cb: (err: Error | null) => void): void;
    createOffer(url: string): Draft;
    getInventoryContents(
      appid: number,
      contextid: number,
      tradableOnly: boolean,
      cb: (
        err: Error | null,
        items: (RustItem & { tradable: boolean })[],
      ) => void,
    ): void;
    getOffer(id: string, cb: (err: Error | null, offer: Offer) => void): void;
  };
export const TradeManager = SteamManager as unknown as {
  new (options: SteamManager.TradeOfferManagerOptions): Manager;
  ETradeOfferState: typeof SteamManager.ETradeOfferState;
  ETradeStatus: typeof SteamManager.ETradeStatus;
};

// Timeouts and SDK failures never carry response bodies, cookies or URLs.
export function steamCall<T>(
  run: (done: (err: Error | null | undefined, value: T) => void) => void,
) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Steam timeout")), 30000);
    const done = (err: Error | null | undefined, value: T) => {
      clearTimeout(timer);
      if (err) reject(Error("Steam request failed"));
      else resolve(value);
    };
    try {
      run(done);
    } catch {
      clearTimeout(timer);
      reject(Error("Steam request failed"));
    }
  });
}
