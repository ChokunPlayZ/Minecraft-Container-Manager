import { describe, expect, it } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import {
  parseBungeeYaml,
  parseVelocityToml,
  ProxyConfigError,
  serializeBungeeYaml,
  serializeVelocityToml,
} from '../src/lib/proxy-config';

const velocity = `# Config version. Do not change this
config-version = "2.7"

bind = "0.0.0.0:25565"
motd = "<#09add3>A Velocity Proxy" # MiniMessage
show-max-players = 500
online-mode = true
force-key-authentication = true
player-info-forwarding-mode = "modern"
forwarding-secret-file = 'forwarding.secret'

[servers]
# Backends
lobby = "127.0.0.1:30066"
"mini games" = '127.0.0.1:30067' # quoted key
minigames = "127.0.0.1:30068"

# In what order we should try servers
try = [
    "lobby", # first
    "minigames",
]

[forced-hosts]
"lobby.example.com" = [
    "lobby"
]

[advanced]
compression-threshold = 256
custom-note = """
# not a comment
[servers]
"""

[query]
enabled = false
port = 25565
`;

const waterfall = `# Waterfall configuration
server_connect_timeout: 5000
listeners:
- query_port: 25577
  motd: '&1Another #1 proxy'   # shown in the list
  priorities:
  - lobby
  - survival
  host: 0.0.0.0:25577
  max_players: 1
  force_default_server: false
  forced_hosts:
    pvp.example.com: pvp
  proxy_protocol: true
- query_port: 25578
  host: 0.0.0.0:25578
remote_ping_cache: -1
online_mode: true
ip_forward: false
groups:
  md_5:
  - admin
permissions:
  default:
  - bungeecord.command.server
  custom:
  - my.permission
servers:
  # main lobby
  lobby:
    motd: '&1Lobby'
    address: localhost:25565
    restricted: false
  survival:
    motd: "Survival"
    address: localhost:25566
    restricted: true
    custom_option: 7
  pvp:
    address: localhost:25567
timeout: 30000
`;

/** Every line of the original must survive, apart from the ones named. */
function expectLines(before: string, after: string, removed: string[], added: string[]) {
  const diff = (a: string[], b: string[]) => {
    const rest = [...b];
    return a.filter((line) => {
      const i = rest.indexOf(line);
      if (i < 0) return true;
      rest.splice(i, 1);
      return false;
    });
  };
  expect(diff(before.split('\n'), after.split('\n'))).toEqual(removed);
  expect(diff(after.split('\n'), before.split('\n'))).toEqual(added);
}

describe('velocity.toml preservation', () => {
  const base = () => parseVelocityToml(velocity);

  it('reads # inside strings and keeps file order', () => {
    expect(base().motd).toBe('<#09add3>A Velocity Proxy');
    expect(base().servers.map((s) => s.name)).toEqual(['lobby', 'mini games', 'minigames']);
    expect(base().tryServers).toEqual(['lobby', 'minigames']);
  });

  it('returns an untouched document exactly, including CRLF files', () => {
    expect(serializeVelocityToml(base(), velocity)).toBe(velocity);
    const crlf = velocity.replace(/\n/g, '\r\n');
    expect(serializeVelocityToml(parseVelocityToml(crlf), crlf)).toBe(crlf);
  });

  it('changes only the edited field', () => {
    const out = serializeVelocityToml({ ...base(), showMaxPlayers: 0 }, velocity);
    expectLines(velocity, out, ['show-max-players = 500'], ['show-max-players = 0']);
    expect(parseToml(out)['show-max-players']).toBe(0);
  });

  it('escapes quotes, backslashes and apostrophes', () => {
    const motd = `Steve's "Server" \\o/ #1\nsecond`;
    const out = serializeVelocityToml({ ...base(), motd }, velocity);
    expect(parseToml(out).motd).toBe(motd);
    expect(out).toContain(' # MiniMessage\n');
  });

  it('adds and removes backends and priorities in place', () => {
    const cfg = base();
    cfg.servers = [...cfg.servers.filter((s) => s.name !== 'minigames'), { name: 'sky', address: 'mcm-abc:25565' }];
    cfg.tryServers = ['lobby', 'sky'];
    const out = serializeVelocityToml(cfg, velocity);
    expectLines(
      velocity,
      out,
      ['minigames = "127.0.0.1:30068"', '    "minigames",'],
      ['sky = "mcm-abc:25565"', '    "sky",'],
    );
    expect(parseVelocityToml(out).tryServers).toEqual(['lobby', 'sky']);
    expect(out).toContain('"lobby.example.com" = [\n    "lobby"\n]');
  });

  it('keeps array comments when a fallback is removed and set again', () => {
    const out = serializeVelocityToml({ ...base(), tryServers: ['minigames', 'lobby'] }, velocity);
    expect(parseVelocityToml(out).tryServers).toEqual(['minigames', 'lobby']);
    expect(out).toContain('try = [\n    "minigames",\n    "lobby",\n]');
  });

  it('invents no backend and can empty the list', () => {
    const out = serializeVelocityToml({ ...base(), servers: [], tryServers: [] }, velocity);
    expect(parseVelocityToml(out)).toMatchObject({ servers: [], tryServers: [] });
    expect(out).not.toContain('localhost');
  });

  it('writes missing keys and sections', () => {
    const original = '# mine\nbind = "0.0.0.0:1"\n';
    const out = serializeVelocityToml(
      {
        ...parseVelocityToml(original),
        onlineMode: false,
        servers: [{ name: 'a', address: 'h:1' }],
        tryServers: ['a'],
      },
      original,
    );
    expect(parseToml(out)).toEqual({ bind: '0.0.0.0:1', 'online-mode': false, servers: { a: 'h:1', try: ['a'] } });
    expect(out.startsWith(original.trimEnd())).toBe(true);
  });

  it('refuses files it cannot edit safely', () => {
    expect(() => parseVelocityToml('motd = "unterminated')).toThrow(ProxyConfigError);
    expect(() => parseVelocityToml('servers = { lobby = "a:1" }\n')).toThrow(ProxyConfigError);
  });
});

describe('BungeeCord config.yml preservation', () => {
  const base = () => parseBungeeYaml(waterfall);

  it('returns an untouched document exactly', () => {
    expect(serializeBungeeYaml(base(), waterfall)).toBe(waterfall);
  });

  it('changes only the edited field', () => {
    const out = serializeBungeeYaml({ ...base(), showMaxPlayers: 80 }, waterfall);
    expectLines(waterfall, out, ['  max_players: 1'], ['  max_players: 80']);
    expect(() => parseYaml(out)).not.toThrow();
  });

  it('writes online mode and forwarding', () => {
    const out = serializeBungeeYaml({ ...base(), onlineMode: false, playerInfoForwardingMode: 'legacy' }, waterfall);
    expectLines(waterfall, out, ['online_mode: true', 'ip_forward: false'], ['online_mode: false', 'ip_forward: true']);
  });

  it('escapes apostrophes and line breaks', () => {
    for (const motd of ["Steve's Server", 'say "hi" \\ #2\nline: two']) {
      const out = serializeBungeeYaml({ ...base(), motd }, waterfall);
      expect(parseYaml(out).listeners[0].motd).toBe(motd);
      expect(out).toContain('# shown in the list');
    }
  });

  it('removes and adds backends and priorities in place', () => {
    const cfg = base();
    cfg.servers = [
      ...cfg.servers.filter((s) => s.name !== 'survival'),
      { name: 'sky', address: 'mcm-abc:25565', motd: "Sky's", restricted: false },
    ];
    cfg.tryServers = ['lobby', 'sky'];
    const out = serializeBungeeYaml(cfg, waterfall);
    expectLines(
      waterfall,
      out,
      ['  - survival', '  survival:', '    motd: "Survival"', '    address: localhost:25566', '    restricted: true', '    custom_option: 7'],
      ['  - sky', '  sky:', "    motd: 'Sky''s'", '    address: mcm-abc:25565', '    restricted: false'],
    );
    expect(parseBungeeYaml(out).tryServers).toEqual(['lobby', 'sky']);
    expect(parseYaml(out).listeners[0].forced_hosts).toEqual({ 'pvp.example.com': 'pvp' });
  });

  it('reorders priorities after a fallback is removed and set again', () => {
    const out = serializeBungeeYaml({ ...base(), tryServers: ['survival', 'lobby'] }, waterfall);
    expectLines(waterfall, out, [], []);
    expect(parseYaml(out).listeners[0].priorities).toEqual(['survival', 'lobby']);
  });

  it('invents no backend when the last one is removed', () => {
    const out = serializeBungeeYaml({ ...base(), servers: [], tryServers: [] }, waterfall);
    expect(parseYaml(out).servers).toEqual({});
    expect(parseYaml(out).listeners[0].priorities).toEqual([]);
    expect(out).not.toContain('localhost');
    expect(out).toContain('# main lobby');
  });

  it('adds to the empty flow collections of the default template', () => {
    const cfg = parseBungeeYaml('listeners:\n- priorities: []\n  host: 0.0.0.0:1\nservers: {}\n');
    cfg.servers = [{ name: 'a', address: '[::1]:25565' }];
    cfg.tryServers = ['a'];
    const out = serializeBungeeYaml(cfg, 'listeners:\n- priorities: []\n  host: 0.0.0.0:1\nservers: {}\n');
    expect(parseYaml(out).listeners[0]).toEqual({ priorities: ['a'], host: '0.0.0.0:1' });
    expect(parseYaml(out).servers.a.address).toBe('[::1]:25565');
  });

  it('refuses files it cannot edit safely', () => {
    expect(() => parseBungeeYaml('servers: [a\n')).toThrow(ProxyConfigError);
    expect(() => parseBungeeYaml('servers:\n- a\n')).toThrow(ProxyConfigError);
  });
});

describe('uncommon but valid layouts', () => {
  it.each([
    ['no priorities', '- {host: 0.0.0.0:25577}'],
    ['empty priorities', '- {host: 0.0.0.0:25577, priorities: []}'],
    ['null priorities', '- {priorities: , host: 0.0.0.0:25577}'],
  ])('adds priorities to a flow style listener with %s', (_, listener) => {
    const source = `listeners:\n${listener}\nservers: {}\n`;
    const next = { ...parseBungeeYaml(source), tryServers: ['lobby', '007'] };
    const out = serializeBungeeYaml(next, source);
    expect(parseBungeeYaml(out)).toEqual(next);
  });

  it('edits priorities whose dash is on its own line', () => {
    const source = 'listeners:\n- host: a:1\n  priorities:\n    -\n      lobby\n    -\n      pvp\n  max_players: 5\n';
    for (const tryServers of [['pvp'], ['lobby'], [], ['lobby', 'pvp', 'new']]) {
      const next = { ...parseBungeeYaml(source), tryServers };
      expect(parseBungeeYaml(serializeBungeeYaml(next, source))).toEqual(next);
    }
  });

  it('keeps a byte order mark first when adding a root key', () => {
    const source = '\ufeff[servers]\nlobby = "127.0.0.1:25565"\n';
    const out = serializeVelocityToml({ ...parseVelocityToml(source), onlineMode: false }, source);
    expect(out).toBe('\ufeffonline-mode = false\n[servers]\nlobby = "127.0.0.1:25565"\n');
  });
});
