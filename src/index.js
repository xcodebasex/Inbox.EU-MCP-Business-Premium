import { McpServer, fromJsonSchema } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createClient, InboxEuError } from "./client.js";
import { readAdmin } from "./admin.js";
import { listDomains, listMailboxPage } from "./directory.js";
import { resolveReadTarget } from "./read-target.js";
import { ConfigError, loadConfig } from "./config.js";
import { InputError, operations } from "./operations.js";
import { projectResult } from "./results.js";
import { toolArguments } from "./targets.js";
import { createClarification } from "./clarification.js";
import { auditAction, AuditedActionError, AuditError, unconfirmedBatchCount } from "./audit.js";

function textContent(text, auditActionId) {
  const content = [{ type: "text", text }];
  if (auditActionId) content.push({ type: "text", text: "Local audit reference: " + auditActionId });
  return content;
}

function toolError(text, auditActionId) {
  return {
    isError: true,
    ...(auditActionId ? { structuredContent: { auditActionId } } : {}),
    content: textContent(text, auditActionId),
  };
}

function resultText(result) {
  if (result.auditWarning) {
    const { auditWarning, ...outcome } = result;
    return resultText(outcome) + "\n" + auditWarning;
  }
  if (result.message) return result.message;
  const batch = result.summary;
  if (batch) {
    const unconfirmed = unconfirmedBatchCount(batch);
    if (batch.failed || unconfirmed) {
      if (batch.requested === 1 && batch.reported === 1) return result.data[0].message;
      return `${batch.succeeded} created, ${batch.failed} failed, ${unconfirmed} unconfirmed.`;
    }
  }
  return JSON.stringify(result);
}

const invalidParameters = "Check the tool arguments.";

function toolInputSchema(schema, defaults, optional) {
  // Publish which arguments can be omitted, while keeping configured values private.
  const catalogSchema = { ...schema, required: schema.required.filter(field => !optional.has(field)) };
  if (schema.minProperties) catalogSchema.minProperties = Math.max(0, schema.minProperties - Object.keys(defaults).length);
  const input = fromJsonSchema(catalogSchema);
  return {
    ...input,
    "~standard": {
      ...input["~standard"],
      async validate(args) {
        const result = await input["~standard"].validate(args);
        // The SDK puts returned issues in tool output, including validator diagnostics.
        if (result.issues?.length) throw new Error(invalidParameters);
        return result;
      },
    },
  };
}

async function executeOperation(request, operation, args, defaultDomain, signal, auditDirectory, apiKey) {
  if (operation.name === "inboxeu_list_domains") return listDomains(request, signal);
  if (operation.name === "inboxeu_list_mailboxes") return listMailboxPage(request, args, signal);
  const outbound = operation.name === "inboxeu_get_admin" ? undefined : operation.build(args);
  const perform = async onDispatch => {
    const response = outbound
      ? await request({ ...outbound, method: operation.method, signal, onDispatch })
      : await readAdmin(request, { domainAdmin: args.domainAdmin, domainName: defaultDomain }, signal);
    const requestedUsers = operation.name === "inboxeu_create_mailboxes" ? args.body.map(item => item.user) : undefined;
    const { domainName, userId, mailboxEmail } = args;
    return projectResult(operation.name, response, { domainName, userId, mailboxEmail, requestedCount: requestedUsers?.length, requestedUsers });
  };
  return operation.method === "GET" ? perform() : auditAction({ directory: auditDirectory, operation, args, apiKey, perform });
}

function createServer({ mode, readApiKey, toolDefaults, domains, mailboxAddresses, auditDirectory }, clarification) {
  const server = new McpServer({ name: "inboxeu-mcp", version: "1.0.0" }, {
    ...clarification.serverOptions,
    instructions: "For mailbox questions, use inboxeu_get_mailbox with the full mailboxEmail. It discovers the ID. " +
      "For a list across all domains, call inboxeu_list_domains and then inboxeu_list_mailboxes per domain. " +
      "Follow nextOffset until it is null when a complete list is requested. Use inboxeu_get_profile for the current administrator. " +
      "Ask which account the user means when several match. Use verified IDs for authorized changes in full mode.",
  });
  for (const operation of operations) {
    const readOnly = operation.method === "GET";
    if (!readOnly && mode !== "full") continue;
    const explicitMailboxTarget = operation.name === "inboxeu_delete_mailbox";
    const defaults = explicitMailboxTarget ? {} : toolDefaults[operation.name] ?? {};
    const { optional, resolve } = toolArguments(
      operation.inputSchema, defaults, domains, mailboxAddresses, { explicitMailboxTarget },
    );
    const fullSchema = fromJsonSchema(operation.inputSchema)["~standard"];
    server.registerTool(operation.name, {
      description: operation.description,
      inputSchema: toolInputSchema(operation.inputSchema, defaults, optional),
      annotations: {
        readOnlyHint: readOnly,
        destructiveHint: ["PUT", "DELETE"].includes(operation.method) || operation.name === "inboxeu_enable_2fa",
        idempotentHint: readOnly,
        openWorldHint: true,
      },
    }, async (args, ctx) => {
      try {
        const apiKey = readApiKey();
        const request = createClient({ apiKey });
        const signal = ctx.mcpReq.signal;
        const answers = clarification.priorAnswers(ctx, operation.name, args);
        const target = readOnly
          ? await resolveReadTarget(resolve, args, answers, request, signal)
          : resolve(args, answers);
        if (target.missing) {
          return await clarification.askTarget({
            server, ctx, operationName: operation.name, args, answers: target.answers ?? answers, missing: target.missing,
          });
        }
        const checked = await fullSchema.validate(target.values);
        if (checked.issues?.length) throw new InputError(invalidParameters);
        const { auditActionId, ...outcome } = await executeOperation(request, operation, checked.value, toolDefaults.inboxeu_get_domain_admin?.domainName, signal, auditDirectory, apiKey);
        return {
          structuredContent: auditActionId ? { ...outcome, auditActionId } : outcome,
          content: textContent(resultText(outcome), auditActionId),
        };
      } catch (error) {
        const audited = error instanceof AuditedActionError ? error : null;
        const cause = audited ? audited.cause : error;
        const expected = cause instanceof InboxEuError || cause instanceof InputError || cause instanceof ConfigError || cause instanceof AuditError;
        return toolError(expected ? cause.message : "Internal Inbox.eu MCP error.", audited?.auditActionId);
      }
    });
  }
  return server;
}

function main() {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
    return;
  }
  if (config.legacyWrites) {
    process.stderr.write("Read-only mode is active. Set INBOXEU_MODE=full in .env to enable changes.\n");
  }
  const clarification = createClarification();
  serveStdio(() => createServer(config, clarification));
}

main();
