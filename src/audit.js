import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { dnsName } from "./operations.js";

export const auditDirectoryName = ".inboxeu-audit";
export const auditLogName = "actions.jsonl";
export const auditIncomplete = "The action may have been sent, but its audit outcome could not be saved. Check Inbox.eu before retrying.";

const auditNotSent = "The action was not sent, and its audit outcome could not be saved. Check the local audit log location and permissions.";

export class AuditError extends Error {}
class IncompleteAuditLineError extends Error {}
export class AuditedActionError extends Error {
  constructor(cause, auditActionId) {
    super("Audited Inbox.eu action failed.", { cause });
    this.auditActionId = auditActionId;
  }
}

function assertPrivate(stat, expectedType) {
  const validType = expectedType === "directory" ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
  const privateMode = process.platform === "win32" ||
    ((stat.mode & 0o077) === 0 && stat.uid === process.getuid());
  if (!validType || !privateMode) throw new Error("Unsafe audit storage.");
}

async function appendEvent(directory, event) {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  assertPrivate(await lstat(directory), "directory");
  const file = join(directory, auditLogName);
  // lstat also rejects symlinks on platforms without O_NOFOLLOW.
  const existing = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) assertPrivate(existing, "file");
  const flags = constants.O_APPEND | constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(file, flags, 0o600);
  try {
    const stat = await handle.stat();
    assertPrivate(stat, "file");
    // A previous interrupted append may have left an unterminated record.
    // Inspect only the last byte; never repair or rewrite existing history.
    if (stat.size > 0) {
      const last = Buffer.alloc(1);
      const { bytesRead } = await handle.read(last, 0, 1, stat.size - 1);
      if (bytesRead !== 1 || last[0] !== 0x0a) throw new IncompleteAuditLineError();
    }
    const line = Buffer.from(JSON.stringify(event) + "\n");
    // O_APPEND and one write keep independently running MCP processes from
    // overwriting each other's entries on a local filesystem.
    const { bytesWritten } = await handle.write(line);
    if (bytesWritten !== line.length) throw new Error("Incomplete audit record.");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function targetFor(operation, args, apiKey) {
  const target = {};
  const domain = typeof args.domainName === "string" ? args.domainName : args.hostname ?? args.domainName?.name;
  if (typeof domain === "string" && !domain.includes(apiKey)) {
    const normalized = dnsName(domain);
    if (!normalized.includes(apiKey)) target.domainName = normalized;
  }
  for (const name of ["userId", "domainAdmin"]) {
    const value = args[name];
    if (typeof value === "string" && Buffer.byteLength(value) <= 256 && !value.includes(apiKey)) {
      target[name] = value;
    }
  }
  if (operation.name.endsWith("_profile") || operation.name.endsWith("_2fa")) {
    target.account = "current_administrator";
  }
  return target;
}

export function unconfirmedBatchCount({ unknown, requested, reported }) {
  return unknown + Math.max(0, requested - reported);
}

function outcomeFor(result) {
  if (result.success === false) return "rejected";
  if (result.valid === null) return "unconfirmed";
  if (!result.summary) return "confirmed";
  const { succeeded, failed, requested } = result.summary;
  if (succeeded === requested && requested > 0) return "confirmed";
  if (succeeded > 0) return "partial";
  if (failed === requested && requested > 0) return "rejected";
  return "unconfirmed";
}

export async function auditAction({ directory, operation, args, apiKey, perform }) {
  const actionId = randomUUID();
  const common = { version: 1, actionId, operation: operation.name, method: operation.method };
  const write = record => appendEvent(directory, { ...common, time: new Date().toISOString(), ...record });
  try {
    await write({ event: "attempt", target: targetFor(operation, args, apiKey) });
  } catch (error) {
    if (error instanceof IncompleteAuditLineError) {
      throw new AuditError("Inbox.eu action was not sent: the local audit log has an incomplete final line. Stop the MCP server and review the log before retrying.");
    }
    throw new AuditError("Inbox.eu action was not sent: could not write the local audit log. Check its location and permissions.");
  }
  let result;
  let dispatched = false;
  const markDispatched = () => { dispatched = true; };
  try {
    result = await perform(markDispatched);
  } catch (error) {
    const httpStatus = dispatched && Number.isInteger(error?.httpStatus) ? error.httpStatus : undefined;
    try {
      await write({ event: "outcome", status: dispatched ? "unconfirmed" : "not_sent", httpStatus });
    } catch {
      if (!dispatched) throw new AuditError(auditNotSent);
      throw new AuditedActionError(new AuditError(auditIncomplete), actionId);
    }
    throw dispatched ? new AuditedActionError(error, actionId) : error;
  }
  const status = outcomeFor(result);
  try {
    await write({ event: "outcome", status });
  } catch {
    return { ...result, auditWarning: auditIncomplete, auditActionId: actionId };
  }
  const needsReference = (operation.name === "inboxeu_delete_mailbox" && status === "confirmed") ||
    status === "unconfirmed" ||
    (status === "partial" && unconfirmedBatchCount(result.summary) > 0);
  return needsReference ? { ...result, auditActionId: actionId } : result;
}
