import { isMap, isScalar, isSeq, parse as parseYamlValue, parseDocument, type Pair, type YAMLMap } from 'yaml';
import { parse as parseToml } from 'smol-toml';

export interface ProxyBackendServer {
  name: string;
  address: string;
  motd?: string;
  restricted?: boolean;
}

export type PlayerForwardingMode = 'modern' | 'bungeeguard' | 'legacy' | 'none';

export interface ProxyConfig {
  bind: string;
  motd: string;
  showMaxPlayers: number;
  onlineMode: boolean;
  playerInfoForwardingMode: PlayerForwardingMode;
  forwardingSecret: string;
  forceDefaultServer: boolean;
  servers: ProxyBackendServer[];
  tryServers: string[];
}

export const DEFAULT_VELOCITY_TOML = `# Velocity Proxy Configuration
config-version = "2.7"
bind = "0.0.0.0:25577"
motd = "<#09add3>A Velocity Proxy"
show-max-players = 500
online-mode = true
force-key-authentication = true
player-info-forwarding-mode = "modern"
forwarding-secret = ""

# Registered backend servers
# Containers within the panel network can be referenced as "mcm-<server-id>:25565"
[servers]

# Priority fallback servers when players connect
try = []

[forced-hosts]
`;

export const DEFAULT_BUNGEE_YAML = `# BungeeCord / Waterfall Proxy Configuration
listeners:
- query_port: 25577
  motd: '&1A BungeeCord Proxy'
  tab_list: GLOBAL_PING
  query_enabled: false
  proxy_protocol: false
  forced_hosts: {}
  ping_passthrough: false
  priorities: []
  bind_local_address: true
  host: 0.0.0.0:25577
  max_players: 500
  tab_size: 60
  force_default_server: false
remote_ping_timeout: 5000
network_compression_threshold: 256
permissions:
  default:
  - bungeecord.command.server
  - bungeecord.command.list
  admin:
  - bungeecord.command.alert
  - bungeecord.command.end
  - bungeecord.command.ip
  - bungeecord.command.reload
log_pings: true
connection_throttle_limit: 4000
server_connect_timeout: 5000
timeout: 30000
player_limit: -1
prevent_proxy_connections: false
ip_forward: true
servers: {}
`;

/**
 * Extracts the MCM server ID from an address like "mcm-1234-5678:25565"
 */
export function extractContainerId(address: string): string | null {
  const match = address.match(/mcm-([a-f0-9-]+)(?::\d+)?/i);
  return match ? match[1] : null;
}

/**
 * Generates a cryptographically secure random secret for modern player forwarding.
 */
export function generateForwardingSecret(): string {
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(36).substring(2) + Math.random().toString(36).substring(2);
}

/** The file cannot be read or edited safely by the form; it has to be edited as raw text. */
export class ProxyConfigError extends Error {}

// Both formats are edited by splicing new text into the original document, so
// that comments, unknown keys, ordering and formatting survive byte for byte.

interface Span {
  start: number;
  end: number;
}

function splice(text: string, start: number, end: number, replacement: string): string {
  return text.slice(0, start) + replacement + text.slice(end);
}

function newline(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function lineStart(text: string, pos: number): number {
  return pos === 0 ? 0 : text.lastIndexOf('\n', pos - 1) + 1;
}

/** Position just past the line break that ends the line holding `pos`. */
function lineEnd(text: string, pos: number): number {
  if (pos > 0 && text[pos - 1] === '\n') return pos;
  const next = text.indexOf('\n', pos);
  return next < 0 ? text.length : next + 1;
}

function insertLines(text: string, pos: number, lines: string[]): string {
  const eol = newline(text);
  const lead = pos > 0 && text[pos - 1] !== '\n' && text[pos - 1] !== '\ufeff' ? eol : '';
  return splice(text, pos, pos, lead + lines.join(eol) + eol);
}

function skipComment(text: string, pos: number): number {
  const next = text.indexOf('\n', pos);
  return next < 0 ? text.length : next + 1;
}

/** Skips whitespace, line breaks and `#` comments. */
function skipBlank(text: string, pos: number): number {
  for (;;) {
    while (pos < text.length && ' \t\r\n'.includes(text[pos])) pos += 1;
    if (text[pos] !== '#') return pos;
    pos = skipComment(text, pos);
  }
}

/** Removes one entry of a bracketed, comma separated list, keeping the rest as written. */
function removeListItem(text: string, item: Span): string {
  let { start, end } = item;
  const comma = skipBlank(text, end);
  const hasComma = text[comma] === ',';
  if (hasComma) end = comma + 1;
  const first = lineStart(text, start);
  const last = lineEnd(text, end);
  if (!text.slice(first, start).trim() && /^\s*(#.*)?\s*$/.test(text.slice(end, last))) {
    return splice(text, first, last, '');
  }
  if (hasComma) {
    while (text[end] === ' ' || text[end] === '\t') end += 1;
  } else {
    const before = /,[ \t]*$/.exec(text.slice(0, start));
    if (before) start = before.index;
  }
  return splice(text, start, end, '');
}

interface ListSpan extends Span {
  items: (Span & { value: string })[];
}

function appendListItem(text: string, list: ListSpan, literal: string): string {
  const last = list.items[list.items.length - 1];
  if (!last) return splice(text, list.start + 1, list.start + 1, literal);
  const comma = skipBlank(text, last.end);
  const hasComma = text[comma] === ',';
  const indent = text.slice(lineStart(text, last.start), last.start);
  const next = lineEnd(text, hasComma ? comma : last.end);
  if (!indent.trim() && next < list.end) {
    let out = splice(text, next, next, `${indent}${literal}${hasComma ? ',' : ''}${newline(text)}`);
    if (!hasComma) out = splice(out, last.end, last.end, ',');
    return out;
  }
  return hasComma
    ? splice(text, comma + 1, comma + 1, ` ${literal},`)
    : splice(text, last.end, last.end, `, ${literal}`);
}

/**
 * Marks the entries that can stay where they are on the way to `next`; the
 * others are removed and whatever is then missing is appended.
 */
function keptEntries(current: string[], next: string[]): boolean[] {
  let matched = 0;
  return current.map((value) => {
    if (value !== next[matched]) return false;
    matched += 1;
    return true;
  });
}

/** Changes a bracketed list to hold `next`. `locate` re-reads it after every splice. */
function editList(
  text: string,
  locate: (source: string) => ListSpan,
  next: string[],
  literal: (value: string) => string,
): string {
  for (;;) {
    const { items } = locate(text);
    const gone = keptEntries(items.map((item) => item.value), next).lastIndexOf(false);
    if (gone < 0) break;
    text = removeListItem(text, items[gone]);
  }
  for (const value of next.slice(locate(text).items.length)) {
    text = appendListItem(text, locate(text), literal(value));
  }
  return text;
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function assertUniqueNames(servers: ProxyBackendServer[]): void {
  if (new Set(servers.map((s) => s.name)).size !== servers.length) {
    throw new ProxyConfigError('Backend server names must be unique.');
  }
}

// --- TOML -------------------------------------------------------------------
// smol-toml validates the document; this scanner only has to find where things
// are inside a document already known to be valid.

interface TomlEntry {
  table: string[];
  path: string[];
  value: Span;
  line: Span;
}

function skipTomlString(text: string, pos: number): number {
  const quote = text[pos];
  const triple = text.startsWith(quote.repeat(3), pos);
  const close = triple ? quote.repeat(3) : quote;
  pos += close.length;
  while (pos < text.length && !text.startsWith(close, pos)) {
    pos += quote === '"' && text[pos] === '\\' ? 2 : 1;
  }
  pos += close.length;
  // Up to two quotes may directly precede a multi-line terminator.
  while (triple && text[pos] === quote) pos += 1;
  return pos;
}

function skipTomlValue(text: string, pos: number): number {
  if (text[pos] === '"' || text[pos] === "'") return skipTomlString(text, pos);
  if (text[pos] === '[' || text[pos] === '{') {
    let depth = 0;
    do {
      const char = text[pos];
      if (char === '"' || char === "'") {
        pos = skipTomlString(text, pos);
        continue;
      }
      if (char === '#') {
        pos = skipComment(text, pos);
        continue;
      }
      if (char === '[' || char === '{') depth += 1;
      if (char === ']' || char === '}') depth -= 1;
      pos += 1;
    } while (depth > 0 && pos < text.length);
    return pos;
  }
  while (pos < text.length && !'\r\n#,]}'.includes(text[pos])) pos += 1;
  while (text[pos - 1] === ' ' || text[pos - 1] === '\t') pos -= 1;
  return pos;
}

function readTomlKey(text: string, pos: number): { path: string[]; end: number } {
  const path: string[] = [];
  for (;;) {
    while (text[pos] === ' ' || text[pos] === '\t') pos += 1;
    if (text[pos] === '"' || text[pos] === "'") {
      const end = skipTomlString(text, pos);
      path.push(String(parseToml(`k=${text.slice(pos, end)}`).k));
      pos = end;
    } else {
      const bare = /^[A-Za-z0-9_-]+/.exec(text.slice(pos))?.[0];
      if (!bare) throw new ProxyConfigError('Unsupported TOML key.');
      path.push(bare);
      pos += bare.length;
    }
    while (text[pos] === ' ' || text[pos] === '\t') pos += 1;
    if (text[pos] !== '.') return { path, end: pos };
    pos += 1;
  }
}

function scanToml(text: string) {
  const entries: TomlEntry[] = [];
  const tables: { path: string[]; line: Span }[] = [];
  let table: string[] = [];
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while ((pos = skipBlank(text, pos)) < text.length) {
    const start = lineStart(text, pos);
    if (text[pos] === '[') {
      const brackets = text[pos + 1] === '[' ? 2 : 1;
      const key = readTomlKey(text, pos + brackets);
      table = key.path;
      pos = key.end + brackets;
      tables.push({ path: table, line: { start, end: lineEnd(text, pos) } });
      continue;
    }
    const key = readTomlKey(text, pos);
    const valueStart = skipBlank(text, key.end + 1);
    pos = skipTomlValue(text, valueStart);
    entries.push({
      table,
      path: [...table, ...key.path],
      value: { start: valueStart, end: pos },
      line: { start, end: lineEnd(text, pos) },
    });
  }
  return { entries, tables };
}

function tomlString(value: string, previous?: string): string {
  const literal = previous?.startsWith("'") && !previous.startsWith("'''");
  if (literal && !/['\p{Cc}]/u.test(value)) return `'${value}'`;
  return JSON.stringify(value).replace(/\x7f/g, '\\u007F');
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

function setTomlValue(text: string, path: string[], literal: (previous?: string) => string): string {
  const { entries, tables } = scanToml(text);
  const found = entries.find((e) => sameList(e.path, path));
  if (found) {
    const { start, end } = found.value;
    return splice(text, start, end, literal(text.slice(start, end)));
  }
  const parent = path.slice(0, -1);
  const key = path[path.length - 1];
  const assignment = `${tomlKey(key)} = ${literal()}`;
  const siblings = entries.filter((e) => sameList(e.table, parent));
  // Keep new backend servers above the `try` list.
  const after = siblings.filter((e) => e.path[e.path.length - 1] !== 'try').pop();
  if (after) return insertLines(text, after.line.end, [assignment]);
  // A byte order mark is only valid at the very start.
  if (parent.length === 0) return insertLines(text, text.charCodeAt(0) === 0xfeff ? 1 : 0, [assignment]);
  const header = tables.find((t) => sameList(t.path, parent));
  if (header) return insertLines(text, header.line.end, [assignment]);
  const dotted = entries.filter((e) => e.table.length === 0 && e.path[0] === parent[0]).pop();
  if (dotted) return insertLines(text, dotted.line.end, [`${parent[0]}.${assignment}`]);
  return insertLines(text, text.length, ['', `[${parent.join('.')}]`, assignment]);
}

function removeTomlEntry(text: string, path: string[]): string {
  const found = scanToml(text).entries.find((e) => sameList(e.path, path));
  return found ? splice(text, found.line.start, found.line.end, '') : text;
}

function tomlList(text: string, path: string[]): ListSpan {
  const entry = scanToml(text).entries.find((e) => sameList(e.path, path));
  if (!entry) throw new ProxyConfigError(`Could not locate ${path.join('.')}.`);
  const { start, end } = entry.value;
  const items: ListSpan['items'] = [];
  let pos = skipBlank(text, start + 1);
  while (pos < end - 1) {
    const itemEnd = skipTomlValue(text, pos);
    const value = String(parseToml(`v=${text.slice(pos, itemEnd)}`).v);
    items.push({ start: pos, end: itemEnd, value });
    pos = skipBlank(text, itemEnd);
    if (text[pos] === ',') pos = skipBlank(text, pos + 1);
  }
  return { start, end, items };
}

/**
 * Parses Velocity's velocity.toml format into structured ProxyConfig.
 */
export function parseVelocityToml(content: string): ProxyConfig {
  let data: Record<string, unknown>;
  try {
    data = parseToml(content);
  } catch (err) {
    throw new ProxyConfigError(`velocity.toml is not valid TOML: ${(err as Error).message}`);
  }

  function read<T extends string | number | boolean>(key: string, fallback: T): T {
    const value = data[key] ?? fallback;
    if (typeof value !== typeof fallback) {
      throw new ProxyConfigError(`velocity.toml: "${key}" must be a ${typeof fallback}.`);
    }
    return value as T;
  }

  const table = (data.servers ?? {}) as Record<string, unknown>;
  const { entries } = scanToml(content);
  if (typeof table !== 'object' || Array.isArray(table) || entries.some((e) => sameList(e.path, ['servers']))) {
    throw new ProxyConfigError('velocity.toml: "servers" must be written as a [servers] table.');
  }
  const tryServers = table.try ?? [];
  if (!Array.isArray(tryServers) || tryServers.some((name) => typeof name !== 'string')) {
    throw new ProxyConfigError('velocity.toml: "servers.try" must be a list of server names.');
  }
  // Read the names in file order; object keys would sort numeric names first.
  const servers = entries
    .filter((e) => e.path.length === 2 && e.path[0] === 'servers' && e.path[1] !== 'try')
    .map((e) => ({ name: e.path[1], address: table[e.path[1]] as string }));
  if (
    servers.length !== Object.keys(table).filter((key) => key !== 'try').length ||
    servers.some((server) => typeof server.address !== 'string')
  ) {
    throw new ProxyConfigError('velocity.toml: every entry in [servers] must be a "host:port" string.');
  }

  const mode = read('player-info-forwarding-mode', 'modern').toLowerCase();
  return {
    bind: read('bind', '0.0.0.0:25577'),
    motd: read('motd', 'A Velocity Proxy'),
    showMaxPlayers: read('show-max-players', 500),
    onlineMode: read('online-mode', true),
    playerInfoForwardingMode:
      mode === 'bungeeguard' || mode === 'legacy' || mode === 'none' ? mode : 'modern',
    forwardingSecret: read('forwarding-secret', ''),
    forceDefaultServer: false,
    servers,
    tryServers: tryServers as string[],
  };
}

/**
 * Applies the values that differ from `original` to it, leaving the rest untouched.
 */
export function serializeVelocityToml(cfg: ProxyConfig, original = DEFAULT_VELOCITY_TOML): string {
  const base = parseVelocityToml(original);
  assertUniqueNames(cfg.servers);
  if (cfg.servers.some((s) => s.name === 'try')) {
    throw new ProxyConfigError('"try" is reserved and cannot be a server name.');
  }
  let text = original;

  const strings = [
    ['bind', 'bind'],
    ['motd', 'motd'],
    ['playerInfoForwardingMode', 'player-info-forwarding-mode'],
    ['forwardingSecret', 'forwarding-secret'],
  ] as const;
  for (const [field, key] of strings) {
    if (cfg[field] !== base[field]) {
      text = setTomlValue(text, [key], (previous) => tomlString(cfg[field], previous));
    }
  }
  if (cfg.showMaxPlayers !== base.showMaxPlayers) {
    text = setTomlValue(text, ['show-max-players'], () => String(cfg.showMaxPlayers));
  }
  if (cfg.onlineMode !== base.onlineMode) {
    text = setTomlValue(text, ['online-mode'], () => String(cfg.onlineMode));
  }

  for (const server of base.servers) {
    if (!cfg.servers.some((s) => s.name === server.name)) {
      text = removeTomlEntry(text, ['servers', server.name]);
    }
  }
  for (const server of cfg.servers) {
    if (base.servers.find((s) => s.name === server.name)?.address !== server.address) {
      text = setTomlValue(text, ['servers', server.name], (previous) => tomlString(server.address, previous));
    }
  }

  if (!sameList(cfg.tryServers, base.tryServers)) {
    const path = ['servers', 'try'];
    if (!scanToml(text).entries.some((e) => sameList(e.path, path))) {
      text = setTomlValue(text, path, () => '[]');
    }
    text = editList(text, (source) => tomlList(source, path), cfg.tryServers, (value) => tomlString(value));
  }

  if (text !== original) parseVelocityToml(text);
  return text;
}

// --- YAML -------------------------------------------------------------------
// The `yaml` package supplies node positions. Its own stringifier reformats
// documents, so changes are spliced into the source instead.

/** BungeeCord reads YAML 1.1, where `yes`, `on` and friends are booleans. */
const YAML_VERSION = { version: '1.1' } as const;

interface RangedNode {
  range?: [number, number, number] | null;
  flow?: boolean;
}

function rangeOf(node: unknown): [number, number, number] {
  const range = (node as RangedNode | null)?.range;
  if (!range) throw new ProxyConfigError('config.yml has a structure the form cannot edit.');
  return range;
}

/** End of the last character that belongs to a node, excluding trailing comments. */
function endOf(node: unknown): number {
  if ((isMap(node) || isSeq(node)) && !node.flow && node.items.length > 0) {
    const last: unknown = node.items[node.items.length - 1];
    if (isMap(node)) {
      const pair = last as Pair;
      const keyEnd = rangeOf(pair.key)[1];
      return pair.value ? Math.max(keyEnd, endOf(pair.value)) : keyEnd;
    }
    return endOf(last);
  }
  const [start, end] = rangeOf(node);
  return isScalar(node) && start === end ? 0 : end;
}

function findPair(map: unknown, key: string): Pair | undefined {
  if (!isMap(map)) return undefined;
  return map.items.find((pair) => isScalar(pair.key) && String(pair.key.value) === key) as Pair | undefined;
}

function loadYaml(content: string) {
  const doc = parseDocument(content, YAML_VERSION);
  if (doc.errors.length > 0) {
    throw new ProxyConfigError(`config.yml is not valid YAML: ${doc.errors[0].message}`);
  }
  const unsupported = (what: string) => new ProxyConfigError(`config.yml: ${what}.`);
  const isEmpty = (node: unknown) => node == null || (isScalar(node) && node.value === null);
  const root = doc.contents;
  if (!isEmpty(root) && !isMap(root)) throw unsupported('the top level must be a mapping');

  const listeners = findPair(root, 'listeners');
  let listener: YAMLMap | undefined;
  if (listeners && !isEmpty(listeners.value)) {
    const first: unknown = isSeq(listeners.value) ? listeners.value.items[0] : undefined;
    if (!isMap(first)) throw unsupported('"listeners" must be a list of mappings');
    listener = first;
  }

  const servers = findPair(root, 'servers');
  if (servers && !isEmpty(servers.value)) {
    if (!isMap(servers.value) || servers.value.items.some((pair) => !isScalar(pair.key) || !isMap(pair.value))) {
      throw unsupported('"servers" must map each name to its settings');
    }
  }

  const priorities = findPair(listener, 'priorities');
  if (priorities && !isEmpty(priorities.value)) {
    if (!isSeq(priorities.value) || !priorities.value.items.every((item) => isScalar(item))) {
      throw unsupported('"priorities" must be a list of server names');
    }
  }

  return { root: isMap(root) ? root : undefined, listener, servers, priorities };
}

function readYaml<T extends string | number | boolean>(map: unknown, key: string, fallback: T): T {
  const node = findPair(map, key)?.value;
  if (node == null || (isScalar(node) && node.value === null)) return fallback;
  if (isScalar(node)) {
    if (typeof fallback === 'string') return String(node.value) as T;
    if (typeof node.value === typeof fallback) return node.value as T;
  }
  throw new ProxyConfigError(`config.yml: "${key}" must be a ${typeof fallback}.`);
}

/**
 * Parses BungeeCord / Waterfall config.yml into structured ProxyConfig.
 */
export function parseBungeeYaml(content: string): ProxyConfig {
  const { root, listener, servers, priorities } = loadYaml(content);
  return {
    bind: readYaml(listener, 'host', '0.0.0.0:25577'),
    motd: readYaml(listener, 'motd', '&1A BungeeCord Proxy'),
    showMaxPlayers: readYaml(listener, 'max_players', 500),
    onlineMode: readYaml(root, 'online_mode', true),
    playerInfoForwardingMode: readYaml(root, 'ip_forward', false) ? 'legacy' : 'none',
    forwardingSecret: '',
    forceDefaultServer: readYaml(listener, 'force_default_server', false),
    servers: isMap(servers?.value)
      ? servers.value.items.map((pair) => ({
          name: String((pair.key as { value: unknown }).value),
          address: readYaml(pair.value, 'address', ''),
          motd: readYaml(pair.value, 'motd', ''),
          restricted: readYaml(pair.value, 'restricted', false),
        }))
      : [],
    tryServers: isSeq(priorities?.value)
      ? priorities.value.items.map((item) => String((item as { value: unknown }).value))
      : [],
  };
}

function yamlString(value: string, previous?: string, quote = false): string {
  if (previous?.startsWith('"') || /[\p{Cc}\u2028\u2029]/u.test(value)) return JSON.stringify(value);
  const plain =
    !quote &&
    !previous?.startsWith("'") &&
    /^[A-Za-z0-9_./][A-Za-z0-9_./:-]*$/.test(value) &&
    !value.endsWith(':') &&
    parseYamlValue(value, YAML_VERSION) === value;
  return plain ? value : `'${value.replace(/'/g, "''")}'`;
}

/** Position just past the `:` that follows a mapping key. */
function afterColon(text: string, pair: Pair): number {
  return text.indexOf(':', rangeOf(pair.key)[1]) + 1;
}

/** Replaces the value of an existing key; `replacement` starts after the colon. */
function replaceYamlValue(text: string, pair: Pair, replacement: string): string {
  const colon = afterColon(text, pair);
  if (!pair.value || endOf(pair.value) === 0) return splice(text, colon, colon, replacement);
  const end = Math.max(colon, endOf(pair.value));
  // Block scalars and collections own their final line break.
  const tail = text[end - 1] === '\n' ? newline(text) : '';
  return splice(text, colon, end, replacement + tail);
}

/**
 * Adds an entry to a mapping. `lines` hold the entry with its own indentation
 * relative to the key. `owner` is the pair whose value is the mapping.
 */
function addYamlEntry(text: string, map: unknown, owner: Pair | undefined, lines: string[]): string {
  if (isMap(map) && map.items.length > 0) {
    if (map.flow) {
      const close = rangeOf(map)[1] - 1;
      const nested = lines.slice(1).map((line) => line.trim());
      const entry = nested.length ? `${lines[0]} {${nested.join(', ')}}` : lines[0];
      return splice(text, close, close, `, ${entry}`);
    }
    const first = rangeOf(map.items[0].key)[0];
    const indent = ' '.repeat(first - lineStart(text, first));
    return insertLines(text, lineEnd(text, endOf(map)), lines.map((line) => indent + line));
  }
  if (!owner) return insertLines(text, text.length, lines);
  const key = rangeOf(owner.key)[0];
  const indent = ' '.repeat(key - lineStart(text, key) + 2);
  const eol = newline(text);
  return replaceYamlValue(text, owner, lines.map((line) => eol + indent + line).join(''));
}

function setYamlValue(
  text: string,
  map: unknown,
  owner: Pair | undefined,
  key: string,
  value: (previous?: string) => string,
): string {
  const pair = findPair(map, key);
  if (!pair) return addYamlEntry(text, map, owner, [`${yamlString(key)}: ${value()}`]);
  if (!pair.value || endOf(pair.value) === 0) return replaceYamlValue(text, pair, ` ${value()}`);
  const [start, end] = rangeOf(pair.value);
  const previous = text.slice(start, end);
  return splice(text, start, end, value(previous) + (previous.endsWith('\n') ? newline(text) : ''));
}

function removeYamlServer(text: string, name: string): string {
  const { servers } = loadYaml(text);
  const map = servers?.value;
  const pair = findPair(map, name);
  if (!servers || !isMap(map) || !pair) return text;
  const start = rangeOf(pair.key)[0];
  const end = Math.max(rangeOf(pair.key)[1], endOf(pair.value));
  if (map.flow) return removeListItem(text, { start, end });
  const out = splice(text, lineStart(text, start), lineEnd(text, end), '');
  if (map.items.length > 1) return out;
  // A bare `servers:` would read back as null, which BungeeCord rejects.
  const colon = afterColon(text, servers);
  return splice(out, colon, colon, ' {}');
}

function setYamlPriorities(text: string, next: string[]): string {
  const { listener, priorities } = loadYaml(text);
  const seq = priorities?.value;
  if (listener?.flow && (!priorities || !isSeq(seq) || seq.items.length === 0)) {
    // Block entries are not allowed inside `{...}`.
    const list = `[${next.map((name) => yamlString(name)).join(', ')}]`;
    return priorities
      ? replaceYamlValue(text, priorities, ` ${list}`)
      : addYamlEntry(text, listener, undefined, [`priorities: ${list}`]);
  }
  if (!priorities || !isSeq(seq) || seq.items.length === 0) {
    const items = next.map((name) => `- ${yamlString(name)}`);
    if (!priorities) {
      const listeners = findPair(loadYaml(text).root, 'listeners');
      if (!listener || !listeners) throw new ProxyConfigError('config.yml has no listener to hold priorities.');
      return addYamlEntry(text, listener, undefined, ['priorities:', ...items]);
    }
    const key = rangeOf(priorities.key)[0];
    const indent = ' '.repeat(key - lineStart(text, key));
    const eol = newline(text);
    return replaceYamlValue(text, priorities, items.map((item) => eol + indent + item).join(''));
  }

  const values = (node: unknown) => String((node as { value: unknown }).value);
  if (seq.flow) {
    return editList(
      text,
      (source) => {
        const current = loadYaml(source).priorities?.value;
        if (!isSeq(current)) throw new ProxyConfigError('config.yml: could not locate "priorities".');
        const [start, end] = rangeOf(current);
        return {
          start,
          end,
          items: current.items.map((node) => ({ start: rangeOf(node)[0], end: rangeOf(node)[1], value: values(node) })),
        };
      },
      next,
      (value) => yamlString(value),
    );
  }

  const keep = keptEntries(seq.items.map(values), next);
  const last = seq.items[seq.items.length - 1];
  // The dash can be on a line of its own above the name.
  const dashLine = (node: unknown) => {
    const dash = text.slice(0, rangeOf(node)[0]).search(/-\s*$/);
    if (dash < 0) throw new ProxyConfigError('config.yml: "priorities" has a layout the form cannot edit.');
    return lineStart(text, dash);
  };
  const dash = dashLine(last);
  const indent = /^[ \t]*/.exec(text.slice(dash))?.[0] ?? '';
  let out = text;
  const added = next.slice(keep.filter(Boolean).length).map((name) => `${indent}- ${yamlString(name)}`);
  if (added.length) out = insertLines(out, lineEnd(out, rangeOf(last)[1]), added);
  // Remove from the bottom up so earlier offsets stay valid.
  for (let i = seq.items.length - 1; i >= 0; i -= 1) {
    if (keep[i]) continue;
    out = splice(out, dashLine(seq.items[i]), lineEnd(out, rangeOf(seq.items[i])[1]), '');
  }
  if (next.length === 0) {
    const colon = afterColon(text, priorities);
    out = splice(out, colon, colon, ' []');
  }
  return out;
}

/**
 * Applies the values that differ from `original` to it, leaving the rest untouched.
 */
export function serializeBungeeYaml(cfg: ProxyConfig, original = DEFAULT_BUNGEE_YAML): string {
  const base = parseBungeeYaml(original);
  assertUniqueNames(cfg.servers);
  let text = original;

  const setRoot = (key: string, value: string) => {
    text = setYamlValue(text, loadYaml(text).root, undefined, key, () => value);
  };
  const setListener = (key: string, value: (previous?: string) => string) => {
    const { root, listener } = loadYaml(text);
    if (listener) {
      text = setYamlValue(text, listener, undefined, key, value);
    } else if (!findPair(root, 'listeners')) {
      text = addYamlEntry(text, root, undefined, ['listeners:', `- ${key}: ${value()}`]);
    } else {
      throw new ProxyConfigError('config.yml has an empty "listeners" list.');
    }
  };

  if (cfg.bind !== base.bind) setListener('host', (previous) => yamlString(cfg.bind, previous));
  if (cfg.motd !== base.motd) setListener('motd', (previous) => yamlString(cfg.motd, previous, true));
  if (cfg.showMaxPlayers !== base.showMaxPlayers) setListener('max_players', () => String(cfg.showMaxPlayers));
  if (cfg.forceDefaultServer !== base.forceDefaultServer) {
    setListener('force_default_server', () => String(cfg.forceDefaultServer));
  }
  if (cfg.onlineMode !== base.onlineMode) setRoot('online_mode', String(cfg.onlineMode));
  const forward = cfg.playerInfoForwardingMode !== 'none';
  if (forward !== (base.playerInfoForwardingMode !== 'none')) setRoot('ip_forward', String(forward));

  for (const server of base.servers) {
    if (!cfg.servers.some((s) => s.name === server.name)) text = removeYamlServer(text, server.name);
  }
  for (const server of cfg.servers) {
    const before = base.servers.find((s) => s.name === server.name);
    if (!before) {
      const { root, servers } = loadYaml(text);
      const entry = [
        `${yamlString(server.name)}:`,
        `  motd: ${yamlString(server.motd || '&1A Minecraft Server', undefined, true)}`,
        `  address: ${yamlString(server.address)}`,
        `  restricted: ${server.restricted ?? false}`,
      ];
      text = servers
        ? addYamlEntry(text, servers.value, servers, entry)
        : addYamlEntry(text, root, undefined, ['servers:', ...entry.map((line) => `  ${line}`)]);
      continue;
    }
    const set = (key: string, value: (previous?: string) => string) => {
      const pair = findPair(loadYaml(text).servers?.value, server.name);
      text = setYamlValue(text, pair?.value, pair, key, value);
    };
    if (server.address !== before.address) set('address', (previous) => yamlString(server.address, previous));
    if ((server.motd ?? '') !== before.motd) set('motd', (previous) => yamlString(server.motd ?? '', previous, true));
    if (!!server.restricted !== before.restricted) set('restricted', () => String(!!server.restricted));
  }

  if (!sameList(cfg.tryServers, base.tryServers)) text = setYamlPriorities(text, cfg.tryServers);

  if (text !== original) parseBungeeYaml(text);
  return text;
}
