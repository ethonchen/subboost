import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { load } from "js-yaml";

const binary = resolve(process.argv[2]);
const directory = await mkdtemp(join(tmpdir(), "subboost-cli-"));
const local = join(directory, "local.yaml");
const template = join(directory, "template.json");
const output = join(directory, "config.yaml");
const run = (args) => promisify(execFile)(binary, args, { timeout: 10_000 });
const server = createServer((request, response) => {
  if (request.url === "/subscription" && request.headers["user-agent"] === "mihomo/1.19.24") {
    const link = "trojan://demo@one.example:443#Shared";
    response.end(Buffer.from(link).toString("base64"));
    return;
  }
  response.writeHead(403).end();
});

try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}`;

  await writeFile(local, "proxies: [{name: Shared, type: http, server: two.example, port: 8080}]\n");
  await run(["--export-template", "minimal", "-o", template]);
  const custom = JSON.parse(await readFile(template, "utf8"));
  custom.mixedPort = 7777;
  custom.allowLan = false;
  await writeFile(template, JSON.stringify(custom));

  const generated = await run(["-s", `${url}/subscription`, "-i", local, "-t", template, "-o", output]);
  const saved = await readFile(output, "utf8");
  const config = load(saved);
  assert.equal(generated.stdout, "");
  assert.equal(config["mixed-port"], 7777);
  assert.equal(config["allow-lan"], false);
  assert.ok(config.dns.enable);
  assert.deepEqual(config.proxies.map(({ name, type }) => [name, type]), [
    ["Shared", "trojan"],
    ["Shared (2)", "http"],
  ]);
  assert.ok(config["proxy-groups"].length && config.rules.length);
  assert.equal((await stat(output)).mode & 0o777, 0o600);

  const standard = await run(["-i", local]);
  const full = await run(["-i", local, "-t", "full"]);
  assert.ok(load(full.stdout)["proxy-groups"].length > load(standard.stdout)["proxy-groups"].length);

  const info = join(directory, "info.yaml");
  const infoName = "剩余流量: 20 GB";
  await writeFile(info, JSON.stringify({
    proxies: [{ name: infoName, type: "http", server: "quota.example", port: 8080 }],
  }));
  const tagged = await run([
    "-s", `${url}/subscription`, "-p", "机场A",
    "-s", `${url}/subscription`, "--prefix", "机场B",
    "-i", info, "-p", "机场B",
    "-i", local,
  ]);
  const taggedConfig = load(tagged.stdout);
  const taggedInfoName = `[机场B]${infoName}`;
  const taggedNames = ["[机场A]Shared", "[机场B]Shared", taggedInfoName, "Shared"];
  assert.deepEqual(taggedConfig.proxies.map(({ name }) => name), taggedNames);
  const groupMembers = taggedConfig["proxy-groups"].flatMap((group) => group.proxies ?? []);
  assert.ok(taggedNames.every((name) => groupMembers.includes(name)));
  assert.deepEqual(
    taggedConfig["proxy-groups"].filter((group) => group.proxies?.includes(taggedInfoName)).map((group) => group.name),
    ["🚀 节点选择"],
  );

  await assert.rejects(
    run(["-p", "机场A", "-i", local]),
    (error) => error.code === 1 && /Set --prefix once/.test(error.stderr),
  );

  await assert.rejects(
    run(["-i", local, "-s", `${url}/fail?token=DO_NOT_LOG`, "-o", output]),
    (error) => error.code === 1 && /Source 2: HTTP 403/.test(error.stderr) && !error.stderr.includes("DO_NOT_LOG"),
  );
  assert.equal(await readFile(output, "utf8"), saved);
  console.log("SubBoost CLI smoke test passed.");
} finally {
  server.close();
  await rm(directory, { recursive: true, force: true });
}
