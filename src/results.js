import { InboxEuError } from "./client.js";
import { dnsName, emailAddress } from "./operations.js";

const adminFields = [
  "id", "username", "email", "firstName", "lastName", "registered",
  "createdBy", "role", "language", "tos",
];
const preferenceFields = ["itemsPerPage", "userSortField", "userSortOrder"];
const invoiceFields = [
  "orderId", "payer", "payerDomain", "domainId", "created", "start", "finish",
  "quota", "quotaTotal", "invoiceNumber", "sum", "currency", "isRecurrent", "productName",
];
// Only expose scalar mailbox metadata, even when the response contains credentials.
const mailboxFields = [
  "id", "userId", "user", "username", "email", "domainName", "firstName",
  "lastName", "forename", "surname", "status", "quota", "registered", "language",
  "domain_id", "is_premium", "date_created", "date_updated",
];
const mailboxIdentityFields = ["id", "userId", "user", "username", "email", "domainName"];
const premiumMailboxLimit = /^Could not create user\. Reason: You can make maximum (0|[1-9]\d{0,15}) premium users(?:\r?\n)?$/u;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unexpectedShape() {
  return new InboxEuError("Inbox.eu returned an unexpected response.");
}

function unexpectedWriteShape() {
  return new InboxEuError("The change may have been applied. Check Inbox.eu before retrying.");
}

function scalarFields(record, fields) {
  if (!isRecord(record)) throw unexpectedShape();
  const result = {};
  for (const field of fields) {
    const value = record[field];
    if (Object.hasOwn(record, field) &&
        (value === null || ["string", "number", "boolean"].includes(typeof value))) {
      result[field] = value;
    }
  }
  return result;
}

function publicRecord(record, fields) {
  const result = scalarFields(record, fields);
  if (!Object.keys(result).length) throw unexpectedShape();
  return result;
}

function domainResult(data, domainName) {
  let name;
  try {
    name = dnsName(isRecord(data) ? data.name : undefined);
  } catch {
    throw unexpectedShape();
  }
  if (name !== dnsName(domainName)) {
    throw new InboxEuError("Inbox.eu did not confirm the requested domain.");
  }
  const metadata = { name };
  for (const field of ["domainId", "status", "quota"]) {
    if (Number.isSafeInteger(data[field]) && data[field] >= 0) metadata[field] = data[field];
  }
  return { data: metadata };
}

function matchesMailboxId(id, userId) {
  const validId = typeof id === "string" || (Number.isSafeInteger(id) && id >= 0);
  return validId && typeof userId === "string" && userId.length > 0 && String(id) === userId;
}

function matchesMailbox(record, { domainName, userId, mailboxEmail }) {
  if (!isRecord(record)) return false;
  const ids = [record.id, record.userId].filter(value => value != null);
  const names = [record.email, record.user, record.username].filter(value => value != null && value !== "");
  if (!ids.length || !ids.every(id => matchesMailboxId(id, userId))) return false;
  if (mailboxEmail && !names.length) return false;
  try {
    const domain = dnsName(domainName);
    if (record.domainName != null && dnsName(record.domainName) !== domain) return false;
    let expected = mailboxEmail;
    for (const name of names) {
      if (typeof name !== "string") return false;
      const address = emailAddress(name.includes("@") ? name : `${name}@${domain}`);
      expected ??= address;
      if (!address.endsWith("@" + domain) || address !== expected) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function mailboxResult(data, target) {
  const records = Array.isArray(data) ? data : [data];
  if ((target.userId !== undefined || target.mailboxEmail !== undefined) &&
      (records.length !== 1 || !matchesMailbox(records[0], target))) {
    const field = target.mailboxEmail ? "address" : "domain";
    throw new InboxEuError(`Inbox.eu did not confirm the requested mailbox. Check the ${field} and internal ID.`);
  }
  const rows = records.map(item => publicRecord(item, mailboxFields));
  if (target.mailboxEmail) rows[0].email = target.mailboxEmail;
  return { data: Array.isArray(data) ? rows : rows[0] };
}

function writeResult(matchesContract) {
  if (!matchesContract) throw unexpectedWriteShape();
  return { success: true };
}

function twoFactorSetup(data) {
  if (!isRecord(data)) throw unexpectedWriteShape();
  checkWriteOutcome(data);
  const setup = {};
  if (typeof data.isEnabled === "boolean") setup.isEnabled = data.isEnabled;
  if (typeof data.secret === "string" && data.secret.length) {
    setup.secret = data.secret;
  } else if (typeof data.qrCodeImage === "string" && data.qrCodeImage.length) {
    setup.qrCodeImage = data.qrCodeImage;
  }
  if (!Object.keys(setup).length) throw unexpectedWriteShape();
  return { data: setup };
}

function createdImpersonationToken(data) {
  if (!Array.isArray(data) || data.length !== 1) throw unexpectedWriteShape();
  const [item] = data;
  checkWriteOutcome(item);
  const values = isRecord(item)
    ? [item.impersonationToken, item.impersonation_token, item.token]
    : [item];
  const tokens = new Set(values.filter(value => typeof value === "string" && value.trim() && !value.includes("[redacted]")));
  if (tokens.size !== 1) throw unexpectedWriteShape();
  return { impersonationToken: [...tokens][0] };
}

function tokenValidity(data) {
  if (!Array.isArray(data)) throw unexpectedShape();
  if (data.length === 1) {
    const [item] = data;
    const flags = isRecord(item) ? [item.valid, item.isValid] : [item];
    const values = new Set(flags.filter(value => typeof value === "boolean"));
    if (values.size === 1) return { valid: [...values][0] };
  }
  return { valid: null, message: "Inbox.eu did not report whether the token is valid." };
}

// Inbox.eu does not specify a result-item schema. Preserve per-row outcomes
// only when the server supplies a recognizable signal, without echoing errors.
function reportedOutcome(item, creatingMailbox = false) {
  if (item === false) return "failed";
  if (!isRecord(item)) return "unknown";
  const status = typeof item.status === "string" ? item.status.toLowerCase() : null;
  const errors = [item.error, item.errors, item.errorMessages].some(error =>
    error && typeof error === "object" ? Object.keys(error).length > 0 : Boolean(error));
  const flags = [item.success, item.ok, item.isSuccessful];
  if (creatingMailbox) flags.push(item.created);
  if (errors || flags.includes(false) || ["error", "failed", "failure"].includes(status)) {
    return "failed";
  }
  if (flags.includes(true) || ["created", "success", "succeeded"].includes(status)) {
    return "succeeded";
  }
  return "unknown";
}

function checkWriteOutcome(item) {
  if (reportedOutcome(item) === "failed") {
    throw new InboxEuError("Inbox.eu reported a failure. Check the result before retrying.");
  }
}

function authenticationResult(data) {
  if (!Array.isArray(data) && typeof data?.authenticated !== "boolean") throw unexpectedShape();
  for (const item of Array.isArray(data) ? data : [data]) {
    if (item?.authenticated === false || reportedOutcome(item) === "failed") {
      return { authenticated: false, message: "Check your Inbox.eu API key." };
    }
    if (isRecord(item) && Object.hasOwn(item, "authenticated") && item.authenticated !== true) {
      throw unexpectedShape();
    }
  }
  return { authenticated: true };
}

function mailboxRow(identity, outcome, record) {
  const row = { ...identity, outcome };
  if (outcome === "succeeded") return row;
  if (outcome === "unknown") {
    return { ...row, message: "Check whether the mailbox was created before retrying." };
  }
  // Only the recognized provider sentence can supply a quota value.
  const reasons = [record.message, record.error].concat(record.errorMessages ?? []);
  for (const reason of reasons) {
    if (typeof reason !== "string") continue;
    const match = premiumMailboxLimit.exec(reason);
    if (match && Number.isSafeInteger(Number(match[1]))) {
      return { ...row, message: `Premium mailbox limit reached (${match[1]}).` };
    }
  }
  return { ...row, message: "Mailbox creation failed." };
}

function comparableMailboxUser(value) {
  // Compare only explicit, simple local names, not aliases, full addresses or
  // names the provider may derive when the request omitted them.
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)
    ? value.toLowerCase() : undefined;
}

function checkBatchMailboxUsers(batch, requestedUsers) {
  const names = requestedUsers?.map(comparableMailboxUser);
  if (!names?.length || names.includes(undefined)) return batch;
  const remaining = new Map();
  for (const name of names) remaining.set(name, (remaining.get(name) ?? 0) + 1);
  // Each named outcome, including a failure, accounts for one requested mailbox.
  for (const row of batch.data) {
    const name = comparableMailboxUser(row.user);
    if (name === undefined) continue;
    const count = remaining.get(name) ?? 0;
    if (count === 0) throw unexpectedWriteShape();
    remaining.set(name, count - 1);
  }
  return batch;
}

function groupedMailboxRow(item, group) {
  const record = isRecord(item) ? item : {};
  const mailbox = isRecord(record.user) ? record.user : record;
  const identity = {};
  for (const field of mailboxIdentityFields) {
    const value = mailbox[field];
    if ((typeof value === "string" && value.length > 0 && !/[\s\u0000-\u001f\u007f]/u.test(value)) ||
        (["id", "userId"].includes(field) && Number.isSafeInteger(value) && value >= 0)) {
      identity[field] = value;
    }
  }
  if (group === "failed") return mailboxRow(identity, "failed", record);
  // A created-list entry is a provider report. Keep malformed or contradictory
  // entries in the reported count without confirming that a mailbox exists.
  const signal = reportedOutcome(record, true);
  const recognizable = isRecord(item) && (Object.keys(identity).length > 0 || signal === "succeeded");
  const contradicted = signal === "failed" || (mailbox !== record && reportedOutcome(mailbox, true) === "failed");
  return mailboxRow(identity, recognizable && !contradicted ? "succeeded" : "unknown", record);
}

function hasConflictingMailboxIds(rows) {
  const reported = new Set();
  for (const { id, userId } of rows) {
    // Both fields may describe the same ID as a number and a string.
    const ids = new Set([id, userId].filter(value =>
      (typeof value === "string" && value.length > 0 && !/[\s\u0000-\u001f\u007f]/u.test(value)) ||
      (Number.isSafeInteger(value) && value >= 0)).map(String));
    if (ids.size > 1) return true;
    for (const value of ids) {
      if (reported.has(value)) return true;
      reported.add(value);
    }
  }
  return false;
}

function mailboxBatch(data, requested) {
  let results;
  if (Array.isArray(data)) {
    results = data.map(item => {
      const record = isRecord(item) ? item : {};
      return mailboxRow(scalarFields(record, mailboxIdentityFields), reportedOutcome(item, true), record);
    });
  } else if (Array.isArray(data?.created) && Array.isArray(data?.failed)) {
    results = data.created.map(item => groupedMailboxRow(item, "created"))
      .concat(data.failed.map(item => groupedMailboxRow(item, "failed")));
  } else {
    throw unexpectedWriteShape();
  }
  // Do not count extra or duplicate rows as acknowledgements of distinct writes.
  if ((requested != null && results.length > requested) || hasConflictingMailboxIds(results)) {
    throw unexpectedWriteShape();
  }
  const summary = { requested: requested ?? null, reported: results.length, succeeded: 0, failed: 0, unknown: 0 };
  for (const { outcome } of results) summary[outcome]++;
  if (data.isSuccessful === false && !summary.failed && !summary.unknown) throw unexpectedWriteShape();
  return { data: results, summary };
}

export function projectResult(name, { status, data: envelope, source }, target = {}) {
  const { requestedCount, userId } = target;
  const data = envelope.data;
  switch (name) {
    case "inboxeu_check_auth":
      return authenticationResult(data);
    case "inboxeu_check_domain":
      return { available: status === 404 };
    case "inboxeu_check_admin_email":
      return { available: status === 422 || status === 404 };
    case "inboxeu_get_2fa_status":
      if (typeof data?.isEnabled !== "boolean") throw unexpectedShape();
      return { data: { isEnabled: data.isEnabled } };
    case "inboxeu_get_profile":
    case "inboxeu_get_admin":
    case "inboxeu_get_domain_admin": {
      const admin = publicRecord(data, adminFields);
      if (isRecord(data.prefs)) admin.prefs = scalarFields(data.prefs, preferenceFields);
      return source ? { data: admin, source } : { data: admin };
    }
    case "inboxeu_list_invoices":
      if (!Array.isArray(data)) throw unexpectedShape();
      return { data: data.map(item => publicRecord(item, invoiceFields)) };
    case "inboxeu_get_domain":
      return domainResult(data, target.domainName);
    case "inboxeu_get_mailbox":
      return mailboxResult(data, target);
    case "inboxeu_update_profile":
      checkWriteOutcome(data);
      return writeResult(isRecord(data));
    case "inboxeu_delete_profile":
    case "inboxeu_delete_mailbox":
      if (typeof data !== "boolean") throw unexpectedWriteShape();
      if (data) return { success: true };
      return { success: false, message: name === "inboxeu_delete_profile"
        ? "Inbox.eu could not delete the profile." : "Inbox.eu could not delete the mailbox." };
    case "inboxeu_enable_2fa":
      return twoFactorSetup(data);
    case "inboxeu_create_impersonation_token":
      return createdImpersonationToken(data);
    case "inboxeu_validate_impersonation_token":
      return tokenValidity(data);
    case "inboxeu_create_mailboxes":
      return checkBatchMailboxUsers(mailboxBatch(data, requestedCount), target.requestedUsers);
    case "inboxeu_update_mailbox":
      if (isRecord(data)) {
        // The observed object acknowledgement contains only the updated mailbox ID.
        return writeResult(Object.keys(data).length === 1 && matchesMailboxId(data.id, userId));
      }
      // The published response uses the same array acknowledgement as the operations below.
    case "inboxeu_create_admin":
    case "inboxeu_invite_admin":
    case "inboxeu_disable_2fa":
    case "inboxeu_send_mailbox_details":
    case "inboxeu_update_mailbox_filters":
    case "inboxeu_remove_domain_admin":
      if (Array.isArray(data)) data.forEach(checkWriteOutcome);
      return writeResult(Array.isArray(data));
    default:
      throw new Error("Missing result projection.");
  }
}
