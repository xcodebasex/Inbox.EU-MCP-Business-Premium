import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { auditAction, auditIncomplete, auditLogName } from "../src/audit.js";
import { createClient } from "../src/client.js";

test("records the attempt before dispatch and warns when only the outcome cannot be saved", async t => {
  const parent = await mkdtemp(join(tmpdir(), "inboxeu-audit-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, "audit");
  const file = join(directory, auditLogName);
  const displaced = join(parent, "retained-audit");
  let calls = 0;
  const result = await auditAction({
    directory,
    operation: { name: "inboxeu_delete_mailbox", method: "DELETE" },
    args: { domainName: "example.com", userId: "123" },
    apiKey: "test-secret",
    async perform(markDispatched) {
      calls++;
      const attempt = JSON.parse(await readFile(file, "utf8"));
      assert.equal(attempt.event, "attempt");
      if (process.platform !== "win32") {
        assert.equal((await stat(directory)).mode & 0o777, 0o700);
        assert.equal((await stat(file)).mode & 0o777, 0o600);
      }
      markDispatched();
      // Move the existing log aside and put a file where its directory is expected.
      await rename(directory, displaced);
      await rename(join(displaced, auditLogName), directory);
      return { success: true };
    },
  });
  assert.equal(calls, 1);
  const attempt = JSON.parse(await readFile(directory, "utf8"));
  assert.equal(attempt.event, "attempt");
  assert.deepEqual(result, { success: true, auditWarning: auditIncomplete, auditActionId: attempt.actionId });
});


for (const blockOutcome of [false, true]) {
  test(`an already cancelled action never dispatches when its audit outcome ${blockOutcome ? "cannot" : "can"} be saved`, async t => {
    const parent = await mkdtemp(join(tmpdir(), "inboxeu-audit-"));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const directory = join(parent, "audit");
    const file = join(directory, auditLogName);
    const retained = join(parent, "retained-audit");
    let fetches = 0;
    const request = createClient({
      apiKey: "test-secret",
      fetchImpl: async () => {
        fetches++;
        throw new Error("Unexpected fixture request");
      },
    });
    const signal = AbortSignal.abort();
    await assert.rejects(auditAction({
      directory,
      operation: { name: "inboxeu_delete_mailbox", method: "DELETE" },
      args: { domainName: "example.com", userId: "123" },
      apiKey: "test-secret",
      async perform(onDispatch) {
        if (blockOutcome) {
          await rename(directory, retained);
          await rename(join(retained, auditLogName), directory);
        }
        return request({ method: "DELETE", path: "/api/v1/domains/example.com/mail_users/123", signal, onDispatch });
      },
    }), error => {
      assert.match(error.message, /(?:cancelled before it was sent|action was not sent)/);
      if (blockOutcome) assert.match(error.message, /audit outcome could not be saved/);
      assert.doesNotMatch(error.message, /Check Inbox\.eu before retrying/);
      assert.equal(Object.hasOwn(error, "auditActionId"), false);
      return true;
    });
    assert.equal(fetches, 0);
    const raw = await readFile(blockOutcome ? directory : file, "utf8");
    const events = raw.trimEnd().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => [event.event, event.actionId, event.status]), [
      ["attempt", events[0].actionId, undefined],
      ...(blockOutcome ? [] : [["outcome", events[0].actionId, "not_sent"]]),
    ]);
    assert.doesNotMatch(raw, /test-secret|cancelled/);
  });
}
