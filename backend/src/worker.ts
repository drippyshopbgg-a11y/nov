import { check } from "./db";
import { seed, priceTick } from "./pricing";
import { delay } from "./config";
await check();
await seed();
for (;;) {
  try {
    await priceTick();
  } catch {
    console.error("Quote worker deferred a batch");
  }
  await delay(5100);
}
