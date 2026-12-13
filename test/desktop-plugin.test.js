import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { operations } from "../src/operations.js";

test("desktop preparation emits a host-compatible stdio command and leaves the key in the project", async t => {
  const project = await mkdtemp(path.join(tmpdir(), "inboxeu desktop "));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(project)), path.resolve(tmpdir()));
    return rm(project, { recursive: true, force: true });
  });
  const plugin = path.join(project, "plugins", "inboxeu-business");
  const script = path.join(project, "scripts", "prepare-desktop-plugin.mjs");
  const entry = path.join(project, "src", "index.js");
  await Promise.all([plugin, path.dirname(script), path.dirname(entry)].map(dir => mkdir(dir, { recursive: true })));
  await copyFile(new URL("../scripts/prepare-desktop-plugin.mjs", import.meta.url), script);
  await writeFile(entry, "");
  await writeFile(path.join(project, ".env"), "INBOXEU_API_KEY=fixture-key\n");

  const prepare = () => execFileSync(process.execPath, [script], { cwd: tmpdir(), stdio: "pipe" });
  prepare();
  const configPath = path.join(plugin, "mcp.json");
  const first = await readFile(configPath, "utf8");
  assert.deepEqual(JSON.parse(first), {
    $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: { inboxeu: { type: "stdio", command: "node", args: [entry] } },
  });
  prepare();
  assert.equal(await readFile(configPath, "utf8"), first);
  assert.deepEqual(await readdir(plugin), ["mcp.json"]);
});

test("the regenerated Desktop command launches the updated copy in read-only mode", { timeout: 20_000 }, async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), "inboxeu launch "));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const cwd = path.join(workspace, "host working directory");
  await mkdir(cwd);
  await writeFile(path.join(cwd, ".env"), "INBOXEU_MODE=wrong-directory\n");

  const original = path.join(workspace, "original copy");
  const updated = path.join(workspace, "updated copy");
  const scriptName = path.join("scripts", "prepare-desktop-plugin.mjs");
  const pluginDir = path.join("plugins", "inboxeu-business");
  const configName = path.join(pluginDir, "mcp.json");

  async function prepare(project) {
    await Promise.all([path.dirname(scriptName), pluginDir].map(dir => mkdir(path.join(project, dir), { recursive: true })));
    await Promise.all([
      copyFile(new URL("../scripts/prepare-desktop-plugin.mjs", import.meta.url), path.join(project, scriptName)),
      copyFile(new URL("../package.json", import.meta.url), path.join(project, "package.json")),
      cp(new URL("../src/", import.meta.url), path.join(project, "src"), { recursive: true }),
      symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), path.join(project, "node_modules"), "junction"),
    ]);
    if (project === updated) await copyFile(path.join(original, configName), path.join(project, configName));
    execFileSync(process.execPath, [path.join(project, scriptName)], { cwd, stdio: "pipe", timeout: 5_000 });
    return JSON.parse(await readFile(path.join(project, configName), "utf8")).mcpServers.inboxeu;
  }

  const first = await prepare(original);
  assert.deepEqual(first.args, [path.join(original, "src", "index.js")]);
  // Neither the old copy nor the host working directory may supply settings for the new copy.
  await writeFile(path.join(original, ".env"), "INBOXEU_MODE=wrong-copy\n");
  const launch = await prepare(updated);
  assert.equal(launch.type, "stdio");
  assert.deepEqual(launch.args, [path.join(updated, "src", "index.js")]);

  const client = new Client({ name: "inboxeu-desktop-smoke", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
  const transport = new StdioClientTransport({
    command: launch.command,
    args: launch.args,
    cwd,
    // Keep the emitted command on PATH, but use the same Node installation as the test runner.
    env: { PATH: path.dirname(process.execPath), NODE_OPTIONS: "" },
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name).sort();
    assert.ok(names.includes("inboxeu_list_mailboxes"));
    assert.deepEqual(names, operations.filter(operation => operation.method === "GET").map(operation => operation.name).sort());
    assert.ok(!names.includes("inboxeu_delete_mailbox"));
  } finally {
    await client.close();
  }
});
