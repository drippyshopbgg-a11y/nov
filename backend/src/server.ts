import { settleDue } from "./funded";
import { app } from "./app";
import { C } from "./config";
import { check, close } from "./db";
import { seed } from "./pricing";
await check();
await seed();
const server = app.listen(C.PORT, C.DEMO_LOGIN ? "127.0.0.1" : "0.0.0.0", () =>
  console.log("Rustyball listening at " + C.APP_URL),
);
// Database deadlines survive restarts. Every API replica can drain the queue.
let closing = false;
let timer: ReturnType<typeof setTimeout>;
async function tick() {
  try {
    await settleDue();
  } catch {
    console.error("Coinflip settlement delayed");
  }
  if (!closing) timer = setTimeout(tick, 400);
}
void tick();
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    closing = true;
    clearTimeout(timer);
    server.close(() => void close());
  });
