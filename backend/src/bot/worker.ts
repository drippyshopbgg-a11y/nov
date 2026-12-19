import { check } from "../db";
import { C, delay } from "../config";
import { mockTick } from "./mock";

async function start() {
  await check();
  if (!C.BOT_MOCK_MODE) {
    const { live } = await import("./live");
    return live();
  }
  for (;;) {
    try {
      await mockTick();
    } catch {
      console.error("Mock tick deferred");
    }
    await delay(750);
  }
}
// Never let an unhandled SDK exception print request data or login details.
function fatal() {
  console.error(
    "Trade worker stopped. Check server configuration and connectivity.",
  );
  process.exit(1);
}
process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);
start().catch(fatal);
