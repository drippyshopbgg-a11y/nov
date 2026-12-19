import { readFileSync } from "node:fs";
import { tx, check, close } from "./db";
import { scope, C } from "./config";
try {
  await tx(async (q) => {
    await q.query(
      readFileSync(new URL("./schema.sql", import.meta.url), "utf8"),
    );
    await q.query(
      "INSERT INTO deployment(scope) VALUES($1) ON CONFLICT DO NOTHING",
      [scope],
    );
    if ((await q.query("select scope from deployment")).rows[0].scope !== scope)
      throw Error("Wrong database");
    if (C.BOT_MOCK_MODE) {
      await q.query(`UPDATE deposit_items i SET bot_assetid=i.assetid FROM credits c
        WHERE i.deposit_id=c.deposit_id AND i.reserved AND i.bot_assetid IS NULL`);
    }
  });
  await check();
  console.log("Schema ready");
} finally {
  await close();
}
