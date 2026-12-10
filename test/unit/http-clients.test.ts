import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HttpNotifyClient } from "../../src/adapters/http-clients.ts";

const clientReplying = (body: unknown) =>
  new HttpNotifyClient({ baseUrl: "https://notify.test", token: "t", fetch: async () => new Response(JSON.stringify(body), { status: 200 }) });

describe("HttpNotifyClient.syncSchedule (A-13)", () => {
  it("lit changed quand Notify a enregistré le planning", async () => {
    assert.deepEqual(await clientReplying({ changed: true }).syncSchedule("acc", "shop"), { changed: true });
    assert.deepEqual(await clientReplying({ changed: false }).syncSchedule("acc", "shop"), { changed: false });
  });

  it("un 200 removed:true (relecture illisible) est un échec, pas un « unchanged »", async () => {
    await assert.rejects(clientReplying({ removed: true }).syncSchedule("acc", "shop"), /notify_schedule_not_stored/);
  });

  it("un 200 sans changed booléen est un échec", async () => {
    await assert.rejects(clientReplying({}).syncSchedule("acc", "shop"), /notify_schedule_not_stored/);
    await assert.rejects(clientReplying({ changed: "yes" }).syncSchedule("acc", "shop"), /notify_schedule_not_stored/);
  });
});
