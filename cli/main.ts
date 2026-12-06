import { createReadStream } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stdin, stdout } from "node:process";
import { parseArgs } from "node:util";
import { buildDefaultSubBoostTemplateConfig } from "@subboost/core/config/defaults";
import { BaseConfigYamlError, configToYaml, generateClashConfig } from "@subboost/core/generator";
import { parseSubscription } from "@subboost/core/parser";
import { MAX_SUBSCRIPTION_CONTENT_LENGTH } from "@subboost/core/parser/limits";
import { buildGenerateOptionsFromConfig } from "@subboost/core/subscription/config-utils";
import { normalizeNodeOriginName } from "@subboost/core/subscription/node-source-state";
import { tryNormalizeSubscriptionUrlInput } from "@subboost/core/subscription/url-input";
import { TEMPLATES } from "@subboost/core/templates";
import { validateSubBoostTemplateConfig } from "@subboost/core/templates/config-template";
import type { TemplateType } from "@subboost/core/types/config";
import type { ParsedNode } from "@subboost/core/types/node";
import { version } from "./version.json";

const HELP = `SubBoost CLI

Usage:
  subboost --subscription URL [--prefix LABEL] [--subscription URL ...] [--template TEMPLATE] [-o FILE]
  subboost --input FILE [--prefix LABEL] [--input FILE ...] [--template TEMPLATE] [-o FILE]
  subboost --export-template PRESET [-o FILE]

Options:
  -s, --subscription URL      Read an HTTP(S) subscription, repeatable.
  -i, --input FILE            Read a local subscription or - for stdin, repeatable.
  -p, --prefix LABEL          Add [LABEL] to each node from the preceding -s or -i.
  -t, --template TEMPLATE     minimal, standard (default), full, or a SubBoost JSON template.
  -o, --output FILE           Write to FILE or - for stdout (default).
      --user-agent VALUE      HTTP User-Agent (default: mihomo/1.19.24).
      --export-template PRESET
                              Write an editable JSON template for a built-in preset.
  -h, --help                  Show usage.
  -v, --version               Show CLI version.

Remote subscriptions and local inputs can be combined in a single command.
`;

function parseOptions(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      tokens: true,
      options: {
        subscription: { type: "string", short: "s", multiple: true },
        input: { type: "string", short: "i", multiple: true },
        prefix: { type: "string", short: "p", multiple: true },
        template: { type: "string", short: "t" },
        output: { type: "string", short: "o" },
        "user-agent": { type: "string" },
        "export-template": { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch {
    throw new Error("Invalid arguments. See --help.");
  }
}

type InputSource = {
  kind: "subscription" | "input";
  value: string;
  prefix?: string;
};

function collectSources(tokens: ReturnType<typeof parseOptions>["tokens"]): InputSource[] {
  const sources: InputSource[] = [];
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (token.name === "subscription" || token.name === "input") {
      sources.push({ kind: token.name, value: token.value! });
    }
    if (token.name === "prefix") {
      const source = sources.at(-1);
      if (!source || source.prefix !== undefined) {
        throw new Error("Set --prefix once after each --subscription or --input.");
      }
      const prefix = token.value?.trim();
      if (!prefix || /[\r\n]/.test(prefix)) throw new Error("Provide a non-empty, single-line prefix.");
      source.prefix = prefix;
    }
  }
  return sources;
}

function isPreset(value: string): value is TemplateType {
  return Object.hasOwn(TEMPLATES, value);
}

async function readText(chunks: AsyncIterable<Uint8Array>): Promise<string> {
  const buffers: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of chunks) {
    total += chunk.byteLength;
    if (total > MAX_SUBSCRIPTION_CONTENT_LENGTH) throw new Error("Input exceeds 10 MiB.");
    buffers.push(chunk);
  }
  return Buffer.concat(buffers, total).toString("utf8");
}

async function readLocal(path: string, label: string): Promise<string> {
  const stream = path === "-" ? stdin : createReadStream(path);
  try {
    return await readText(stream);
  } catch (error) {
    const reason = error instanceof Error && !("code" in error) ? error.message : "Unable to read file or stdin.";
    throw new Error(`${label}: ${reason}`);
  }
}

async function fetchSubscription(rawUrl: string, userAgent: string, label: string): Promise<string> {
  const url = tryNormalizeSubscriptionUrlInput(rawUrl);
  if (!url || !/^https?:\/\//i.test(url)) throw new Error(`${label}: Expected an HTTP(S) URL.`);

  const signal = AbortSignal.timeout(30_000);
  const response = await fetch(url, {
    headers: { "User-Agent": userAgent },
    signal,
  }).catch(() => {
    throw new Error(`${label}: ${signal.aborted ? "Request timed out." : "Request failed."}`);
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${label}: HTTP ${response.status}.`);
  }
  if (!response.body) return "";
  try {
    return await readText(response.body);
  } catch (error) {
    const reason = error instanceof Error && error.message === "Input exceeds 10 MiB."
      ? error.message
      : signal.aborted ? "Request timed out." : "Unable to read response.";
    throw new Error(`${label}: ${reason}`);
  }
}

async function loadTemplate(value: string) {
  if (isPreset(value)) return buildDefaultSubBoostTemplateConfig(value);
  if (value === "-") throw new Error("Template must be a preset or a JSON file.");

  const text = await readLocal(value, "Template");
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Template: Expected valid SubBoost JSON.");
  }
  const result = validateSubBoostTemplateConfig(data);
  if (!result.ok) throw new Error(`Template: ${result.error}`);
  return result.config;
}

async function writeOutput(path: string, content: string) {
  const text = content.endsWith("\n") ? content : `${content}\n`;
  if (path === "-") {
    stdout.write(text);
    return;
  }

  const temporary = await mkdtemp(join(dirname(path), ".subboost-"));
  try {
    const file = join(temporary, "output");
    await writeFile(file, text, { mode: 0o600 });
    await rename(file, path);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function main(argv: string[]) {
  const { values, tokens } = parseOptions(argv);
  if (values.help || argv.length === 0) {
    stdout.write(HELP);
    return;
  }
  if (values.version) {
    stdout.write(`${version}\n`);
    return;
  }

  const output = values.output ?? "-";
  const preset = values["export-template"];
  if (preset !== undefined) {
    if (!isPreset(preset) || values.subscription || values.input || values.prefix || values.template || values["user-agent"]) {
      throw new Error("Use --export-template with minimal, standard, or full and optional --output.");
    }
    await writeOutput(output, JSON.stringify(buildDefaultSubBoostTemplateConfig(preset), null, 2));
    return;
  }
  const sources = collectSources(tokens);
  if (!sources.length) throw new Error("Provide at least one --subscription or --input.");
  if ((values.input?.filter((path) => path === "-").length ?? 0) > 1) {
    throw new Error("Use stdin once per conversion.");
  }

  const { enabledProxyGroups, hiddenProxyGroups, dnsYaml, ...template } = await loadTemplate(
    values.template ?? "standard"
  );
  const hidden = new Set(hiddenProxyGroups);
  const enabled = enabledProxyGroups.filter((group) => !hidden.has(group));
  const nodes: ParsedNode[] = [];
  for (const [index, source] of sources.entries()) {
    const label = `Source ${index + 1}`;
    const content = source.kind === "subscription"
      ? await fetchSubscription(source.value, values["user-agent"] ?? "mihomo/1.19.24", label)
      : await readLocal(source.value, label);
    const parsed = parseSubscription(content);
    if (!parsed.nodes.length) throw new Error(`${label}: No usable nodes found.`);
    const prefix = source.prefix;
    const sourceNodes = prefix === undefined ? parsed.nodes : parsed.nodes.map((node) => ({
      ...normalizeNodeOriginName(node),
      name: `[${prefix}]${node.name}`,
    }));
    nodes.push(...sourceNodes);
    if (parsed.totalFailed) {
      console.error(`subboost: ${label}: ${parsed.totalFailed} item(s) could not be parsed.`);
    }
  }

  const config = generateClashConfig(buildGenerateOptionsFromConfig({
    ...template,
    enabledGroups: enabled,
    enabledRules: enabled,
    ...(dnsYaml.trim() ? { dnsYaml } : {}),
  }, { nodes }));
  if (!config.proxies?.length) throw new Error("No Mihomo-compatible nodes to write.");
  await writeOutput(output, configToYaml(config));
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof BaseConfigYamlError || (error instanceof Error && !("code" in error))
    ? error.message
    : "Conversion failed. Check your inputs and output path.";
  console.error(`subboost: ${message}`);
  process.exitCode = 1;
});
