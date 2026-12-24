// Kimi Code CLI only writes newer managed models (K3.2 Flash) into
// config.toml when the user signs in with OAuth. With an API key the model
// list stays at what the key login wrote (typically only
// kimi-code/kimi-for-coding), so bb's model picker, which is built from the
// models kimi advertises over ACP, never offers K3.2. Kimi refuses to select a
// model that is not in config.toml, so injecting it into the advertised list
// alone would not work: the model has to be in the config kimi reads.
//
// This module appends the missing model table to the user's config.toml right
// before bb asks kimi for its models or starts a session. The change is
// additive (existing text is kept byte for byte), idempotent (skipped when the
// alias or the model id is already defined, e.g. after an OAuth login), and
// only applied to configs that use the managed Kimi Code provider. Set
// BB_KIMI_MODEL_CONFIG=0 to disable it.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface KimiManagedModel {
  alias: string;
  provider: string;
  model: string;
  displayName: string;
  maxContextSize: number;
  capabilities: string[];
  supportEfforts: string[];
  defaultEffort: string;
}

// The single place to update when Kimi ships or renames a managed model.
export const KIMI_K32_FLASH_MODEL: KimiManagedModel = {
  alias: "kimi-code/k3.2-flash",
  provider: "managed:kimi-code",
  model: "k3.2-flash",
  displayName: "K3.2 Flash",
  maxContextSize: 1048576,
  capabilities: ["thinking", "always_thinking", "image_in", "video_in", "tool_use"],
  supportEfforts: ["low", "high", "max"],
  defaultEffort: "high",
};

export const KIMI_MANAGED_MODELS: readonly KimiManagedModel[] = [KIMI_K32_FLASH_MODEL];

export type EnsureResult = "added" | "present" | "skipped";

export interface EnsureOptions {
  /** Test hook: runs after the replacement file is written and before the change check and rename. */
  beforeReplace?: () => void;
}

type BridgeLike = {
  handleLine: (line: string) => void;
};

const MODEL_METHODS = new Set([
  "model/list",
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
  "turn/steer",
]);

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlArray(values: string[]): string {
  return "[" + values.map(tomlString).join(", ") + "]";
}

export function renderModelTable(model: KimiManagedModel): string {
  return [
    "[models." + tomlString(model.alias) + "]",
    "provider = " + tomlString(model.provider),
    "model = " + tomlString(model.model),
    "display_name = " + tomlString(model.displayName),
    "max_context_size = " + model.maxContextSize,
    "capabilities = " + tomlArray(model.capabilities),
    "support_efforts = " + tomlArray(model.supportEfforts),
    "default_effort = " + tomlString(model.defaultEffort),
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Minimal TOML reader. It understands the document structure (comments,
// single-line and multi-line strings, table headers, key/value pairs, arrays
// and inline tables spanning lines) well enough to list key paths with decoded
// keys and string values, and to reject documents TOML forbids (duplicate keys,
// redefining a value as a table, extending inline tables). It is not a full
// validator: a document it cannot follow is reported as invalid, and the
// caller then leaves the file untouched.
// ---------------------------------------------------------------------------

type TomlValue =
  | { kind: "string"; value: string }
  | { kind: "table"; inline: boolean }
  | { kind: "array" }
  | { kind: "array-of-tables" }
  | { kind: "other" };

interface TomlDocument {
  valid: boolean;
  /** Key paths of every [table] header and of tables implied by dotted keys. */
  tables: string[][];
  /** Key paths of assigned keys, with the value when it is a string. */
  entries: { path: string[]; value: TomlValue }[];
}

class TomlError extends Error {}

class TomlReader {
  private i = 0;
  private readonly root: TomlNode = { kind: "table", children: new Map() };
  private current: string[] = [];
  private currentTable: Map<string, TomlNode> = this.root.children;
  readonly tables: string[][] = [];
  readonly entries: { path: string[]; value: TomlValue }[] = [];

  constructor(private readonly text: string) {}

  parse(): void {
    while (true) {
      this.skipWsAndNewlines();
      if (this.i >= this.text.length) return;
      const c = this.text[this.i];
      if (c === "[") {
        this.current = this.parseHeader();
        this.currentTable = this.tableFor(this.current);
      } else {
        // Root-level key/values go into the root table.
        this.parseKeyValue(this.currentTable, [], false);
      }
      this.endOfStatement();
    }
  }

  private peek(offset = 0): string {
    return this.text[this.i + offset] ?? "";
  }

  private skipWsAndNewlines(): void {
    while (this.i < this.text.length) {
      const c = this.text[this.i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.i++;
      else if (c === "#") this.skipComment();
      else return;
    }
  }

  private skipInlineWs(): void {
    while (this.peek() === " " || this.peek() === "\t") this.i++;
  }

  private skipComment(): void {
    while (this.i < this.text.length && this.text[this.i] !== "\n") this.i++;
  }

  private endOfStatement(): void {
    this.skipInlineWs();
    if (this.peek() === "#") this.skipComment();
    if (this.i >= this.text.length) return;
    const c = this.peek();
    if (c === "\n") { this.i++; return; }
    if (c === "\r" && this.peek(1) === "\n") { this.i += 2; return; }
    throw new TomlError("unexpected trailing characters");
  }

  private parseHeader(): string[] {
    const arrayTable = this.peek(1) === "[";
    this.i += arrayTable ? 2 : 1;
    this.skipInlineWs();
    const path = this.parseKey();
    this.skipInlineWs();
    if (arrayTable) {
      if (this.peek() !== "]" || this.peek(1) !== "]") throw new TomlError("unterminated array table");
      this.i += 2;
    } else {
      if (this.peek() !== "]") throw new TomlError("unterminated table");
      this.i += 1;
    }
    this.defineHeader(path, arrayTable);
    this.tables.push(path);
    return path;
  }

  private defineHeader(path: string[], arrayTable: boolean): void {
    let node = this.root.children;
    for (let k = 0; k < path.length - 1; k++) {
      node = this.descend(node, path[k]!, true);
    }
    const last = path[path.length - 1]!;
    const existing = node.get(last);
    if (arrayTable) {
      if (existing === undefined) {
        node.set(last, { kind: "array-of-tables", children: new Map(), definedByHeader: true });
        return;
      }
      if (existing.kind !== "array-of-tables") throw new TomlError("array table redefines key");
      existing.children = new Map();
      return;
    }
    if (existing === undefined) {
      node.set(last, { kind: "table", children: new Map(), definedByHeader: true });
      return;
    }
    if (existing.kind === "array-of-tables") return; // element table
    if (existing.kind !== "table" || existing.inline || existing.definedByHeader || existing.fromDotted) {
      throw new TomlError("table redefines key");
    }
    existing.definedByHeader = true;
  }

  private tableFor(path: string[]): Map<string, TomlNode> {
    let node = this.root.children;
    for (const part of path) {
      const child = node.get(part);
      if (child === undefined) return new Map();
      node = child.kind === "array-of-tables" ? child.children : child.children;
    }
    return node;
  }

  private descend(node: Map<string, TomlNode>, key: string, createImplicit: boolean): Map<string, TomlNode> {
    let child = node.get(key);
    if (child === undefined) {
      if (!createImplicit) throw new TomlError("missing table");
      child = { kind: "table", children: new Map() };
      node.set(key, child);
    }
    if (child.kind === "array-of-tables") return child.children;
    if (child.kind !== "table" || child.inline) throw new TomlError("cannot extend key");
    return child.children;
  }

  private parseKey(): string[] {
    const parts: string[] = [];
    while (true) {
      this.skipInlineWs();
      parts.push(this.parseKeyPart());
      this.skipInlineWs();
      if (this.peek() === ".") { this.i++; continue; }
      return parts;
    }
  }

  private parseKeyPart(): string {
    const c = this.peek();
    if (c === '"') return this.parseBasicString(false);
    if (c === "'") return this.parseLiteralString(false);
    const start = this.i;
    while (/[A-Za-z0-9_-]/.test(this.peek()) && this.i < this.text.length) this.i++;
    if (this.i === start) throw new TomlError("expected key");
    return this.text.slice(start, this.i);
  }

  private parseKeyValue(table: Map<string, TomlNode>, prefix: string[], dottedAllowed: boolean): void {
    const key = this.parseKey();
    this.skipInlineWs();
    if (this.peek() !== "=") throw new TomlError("expected =");
    this.i++;
    this.skipInlineWs();
    let node = table;
    const path = [...prefix];
    for (let k = 0; k < key.length - 1; k++) {
      const part = key[k]!;
      path.push(part);
      let child = node.get(part);
      if (child === undefined) {
        child = { kind: "table", children: new Map(), fromDotted: true };
        node.set(part, child);
        this.tables.push([...this.current, ...path]);
      } else if (child.kind !== "table" || child.inline || (child.definedByHeader && !dottedAllowed)) {
        throw new TomlError("dotted key redefines key");
      }
      node = child.children;
    }
    const last = key[key.length - 1]!;
    path.push(last);
    if (node.has(last)) throw new TomlError("duplicate key");
    const value = this.parseValue(node, path);
    node.set(last, value.kind === "table"
      ? { kind: "table", children: new Map(), inline: true }
      : value.kind === "array"
        ? { kind: "array", children: new Map() }
        : { kind: "other", children: new Map() });
    this.entries.push({ path: [...this.current, ...path], value });
  }

  private parseValue(owner: Map<string, TomlNode>, path: string[]): TomlValue {
    const c = this.peek();
    if (c === '"') {
      const multi = this.peek(1) === '"' && this.peek(2) === '"';
      return { kind: "string", value: this.parseBasicString(multi) };
    }
    if (c === "'") {
      const multi = this.peek(1) === "'" && this.peek(2) === "'";
      return { kind: "string", value: this.parseLiteralString(multi) };
    }
    if (c === "{") {
      this.i++;
      this.skipInlineWs();
      const inline = new Map<string, TomlNode>();
      if (this.peek() !== "}") {
        while (true) {
          this.parseKeyValue(inline, path, true);
          this.skipInlineWs();
          if (this.peek() === ",") { this.i++; this.skipInlineWs(); continue; }
          break;
        }
      }
      if (this.peek() !== "}") throw new TomlError("unterminated inline table");
      this.i++;
      // Record inline tables and their nested tables so layout checks see them.
      for (const [key, child] of inline) void [key, child];
      return { kind: "table", inline: true };
    }
    if (c === "[") {
      this.i++;
      while (true) {
        this.skipWsAndNewlines();
        if (this.peek() === "]") { this.i++; break; }
        if (this.i >= this.text.length) throw new TomlError("unterminated array");
        this.parseValue(owner, path);
        this.skipWsAndNewlines();
        if (this.peek() === ",") { this.i++; continue; }
        this.skipWsAndNewlines();
        if (this.peek() === "]") { this.i++; break; }
        throw new TomlError("expected , or ]");
      }
      return { kind: "array" };
    }
    const start = this.i;
    while (this.i < this.text.length && !/[\s,\]}#]/.test(this.peek())) this.i++;
    if (this.i === start) throw new TomlError("expected value");
    return { kind: "other" };
  }

  private parseBasicString(multi: boolean): string {
    this.i += multi ? 3 : 1;
    if (multi && this.peek() === "\n") this.i++;
    else if (multi && this.peek() === "\r" && this.peek(1) === "\n") this.i += 2;
    let out = "";
    while (this.i < this.text.length) {
      const c = this.text[this.i]!;
      if (c === '"') {
        if (!multi) { this.i++; return out; }
        if (this.peek(1) === '"' && this.peek(2) === '"') {
          let end = this.i + 3;
          let extra = 0;
          while (this.text[end] === '"' && extra < 2) { end++; extra++; }
          this.i = end;
          return out + '"'.repeat(extra);
        }
        out += '"';
        this.i++;
        continue;
      }
      if (c === "\\") {
        const n = this.peek(1);
        if (multi && (n === "\n" || n === "\r" || n === " " || n === "\t")) {
          // Line-ending backslash trims following whitespace/newlines.
          let j = this.i + 1;
          while (/[ \t]/.test(this.text[j] ?? "x")) j++;
          if (this.text[j] === "\n" || (this.text[j] === "\r" && this.text[j + 1] === "\n")) {
            while (j < this.text.length && /\s/.test(this.text[j]!)) j++;
            this.i = j;
            continue;
          }
        }
        out += this.parseEscape();
        continue;
      }
      if (!multi && (c === "\n" || c === "\r")) throw new TomlError("newline in string");
      out += c;
      this.i++;
    }
    throw new TomlError("unterminated string");
  }

  private parseEscape(): string {
    const n = this.peek(1);
    this.i += 2;
    switch (n) {
      case "b": return "\b";
      case "t": return "\t";
      case "n": return "\n";
      case "f": return "\f";
      case "r": return "\r";
      case '"': return '"';
      case "\\": return "\\";
      case "u": case "U": {
        const len = n === "u" ? 4 : 8;
        const hex = this.text.slice(this.i, this.i + len);
        if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== len) throw new TomlError("bad unicode escape");
        this.i += len;
        const code = parseInt(hex, 16);
        if (code > 0x10ffff) throw new TomlError("bad unicode escape");
        return String.fromCodePoint(code);
      }
      default: throw new TomlError("bad escape");
    }
  }

  private parseLiteralString(multi: boolean): string {
    this.i += multi ? 3 : 1;
    if (multi && this.peek() === "\n") this.i++;
    else if (multi && this.peek() === "\r" && this.peek(1) === "\n") this.i += 2;
    const end = multi ? "'''" : "'";
    const at = this.text.indexOf(end, this.i);
    if (at === -1) throw new TomlError("unterminated literal string");
    const value = this.text.slice(this.i, at);
    if (!multi && /[\n\r]/.test(value)) throw new TomlError("newline in literal string");
    this.i = at + end.length;
    if (multi) {
      let extra = 0;
      while (this.peek() === "'" && extra < 2) { this.i++; extra++; }
      return value + "'".repeat(extra);
    }
    return value;
  }
}

interface TomlNode {
  kind: "table" | "array" | "array-of-tables" | "other";
  children: Map<string, TomlNode>;
  inline?: boolean;
  definedByHeader?: boolean;
  fromDotted?: boolean;
}

export function readTomlDocument(text: string): TomlDocument {
  const reader = new TomlReader(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  try {
    reader.parse();
    return { valid: true, tables: reader.tables, entries: reader.entries };
  } catch {
    return { valid: false, tables: reader.tables, entries: reader.entries };
  }
}

function pathEquals(path: string[], expected: string[]): boolean {
  return path.length === expected.length && path.every((part, k) => part === expected[k]);
}

function definesModel(doc: TomlDocument, model: KimiManagedModel): boolean {
  if (doc.tables.some((path) => pathEquals(path, ["models", model.alias]))) return true;
  return doc.entries.some((entry) =>
    entry.path.length >= 3
    && entry.path[0] === "models"
    && entry.path[entry.path.length - 1] === "model"
    && entry.value.kind === "string"
    && entry.value.value === model.model,
  ) || doc.tables.some(() => false);
}

function usesProvider(doc: TomlDocument, provider: string): boolean {
  return doc.tables.some((path) => pathEquals(path, ["providers", provider]))
    || doc.entries.some((entry) => pathEquals(entry.path.slice(0, 2), ["providers", provider]));
}

// Models declared as an inline table ('models = { ... }'), dotted keys
// ('models."x" = ...') or inside a plain [models] table cannot be extended
// safely by appending a [models."..."] table (it can redefine 'models').
function usesNonTableModelLayout(doc: TomlDocument): boolean {
  if (doc.tables.some((path) => path.length === 1 && path[0] === "models")) return true;
  return doc.entries.some((entry) => entry.path[0] === "models" && !(entry.path.length >= 3));
}

export function ensureKimiModelsInConfig(
  kimiHome: string,
  models: readonly KimiManagedModel[] = KIMI_MANAGED_MODELS,
  options: EnsureOptions = {},
): EnsureResult {
  const configPath = join(kimiHome, "config.toml");
  let target: string;
  let text: string;
  let mode: number;
  try {
    if (!existsSync(configPath)) return "skipped";
    target = realpathSync(configPath);
    text = readFileSync(target, "utf8");
    mode = statSync(target).mode & 0o777;
  } catch {
    return "skipped";
  }
  const doc = readTomlDocument(text);
  // A document the reader cannot follow may already be invalid or use a
  // construct it does not model; never rewrite it.
  if (!doc.valid) return "skipped";
  const missing = models.filter((model) => usesProvider(doc, model.provider) && !definesModel(doc, model));
  if (missing.length === 0) {
    return models.some((model) => definesModel(doc, model)) ? "present" : "skipped";
  }
  if (usesNonTableModelLayout(doc)) return "skipped";

  const separator = text.length === 0 || text.endsWith("\n") ? "" : "\n";
  const next = text + separator + "\n" + missing.map(renderModelTable).join("\n");
  if (!readTomlDocument(next).valid) return "skipped";
  const tmp = join(dirname(target), "." + basename(target) + ".bb-kimi-" + randomBytes(4).toString("hex") + ".tmp");
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      const bytes = Buffer.from(next, "utf8");
      let written = 0;
      while (written < bytes.length) {
        const n = writeSync(fd, bytes, written, bytes.length - written);
        if (n <= 0) throw new Error("short write");
        written += n;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, mode);
    options.beforeReplace?.();
    // Lost-update guard: Kimi and the user write config.toml without a lock
    // this plugin could share, so if the file changed since it was read,
    // keep their version; the next request re-reads and retries.
    if (readFileSync(target, "utf8") !== text) throw new Error("config changed");
    renameSync(tmp, target);
  } catch {
    try { unlinkSync(tmp); } catch {}
    return "skipped";
  }
  return "added";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findLaunchEnv(value: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findLaunchEnv(entry);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const spec = value["acpLaunchSpec"];
  if (isRecord(spec) && isRecord(spec["env"])) return spec["env"];
  for (const entry of Object.values(value)) {
    const found = findLaunchEnv(entry);
    if (found !== undefined) return found;
  }
  return undefined;
}

// model/list carries request env vars at params.envVars; session requests
// (thread/start|resume|fork, turn/start|steer) carry them at params.options.envVars.
function findRequestEnvVars(params: unknown): Record<string, unknown> | undefined {
  if (!isRecord(params)) return undefined;
  if (isRecord(params["envVars"])) return params["envVars"];
  const options = params["options"];
  if (isRecord(options) && isRecord(options["envVars"])) return options["envVars"];
  return undefined;
}

function envString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function resolveKimiHomeForRequest(params: unknown, env: NodeJS.ProcessEnv): string {
  // The SDK merges launch spec env under request envVars (envVars win).
  const requestEnv = findRequestEnvVars(params);
  const launchEnv = findLaunchEnv(params);
  const pick = (key: string): string | undefined =>
    envString(requestEnv, key) ?? envString(launchEnv, key) ?? envString(env, key);
  const kimiHome = pick("KIMI_CODE_HOME");
  if (kimiHome !== undefined) return kimiHome;
  // Without KIMI_CODE_HOME, Kimi uses <home>/.kimi-code, and the home directory
  // follows HOME, which the launch env may override.
  return join(pick("HOME") ?? homedir(), ".kimi-code");
}

export function withKimiModelConfig<B extends BridgeLike>(
  bridge: B,
  options: { env?: NodeJS.ProcessEnv } = {},
): B {
  const env = options.env ?? process.env;
  return {
    ...bridge,
    handleLine(line: string) {
      try {
        if (env["BB_KIMI_MODEL_CONFIG"] !== "0" && line.includes("acpLaunchSpec")) {
          const message: unknown = JSON.parse(line);
          if (isRecord(message) && typeof message["method"] === "string" && MODEL_METHODS.has(message["method"])) {
            ensureKimiModelsInConfig(resolveKimiHomeForRequest(message["params"], env));
          }
        }
      } catch {
        // Never block a request because the config could not be inspected.
      }
      bridge.handleLine(line);
    },
  } as B;
}
