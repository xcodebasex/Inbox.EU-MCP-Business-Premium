import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { auditAction, auditIncomplete, auditLogName } from "../src/audit.js";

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


test("a failure before dispatch does not expose a reference", async t => {
  const parent = await mkdtemp(join(tmpdir(), "inboxeu-audit-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, "audit");
  const cancelled = new Error("Cancelled before transport");
  await assert.rejects(auditAction({
    directory,
    operation: { name: "inboxeu_delete_mailbox", method: "DELETE" },
    args: { domainName: "example.com", userId: "123" },
    apiKey: "test-secret",
    async perform() { throw cancelled; },
  }), error => error === cancelled && !Object.hasOwn(error, "auditActionId"));
});
