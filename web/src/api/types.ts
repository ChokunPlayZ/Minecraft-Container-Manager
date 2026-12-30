export type ServerType =
  | 'paper'
  | 'fabric'
  | 'vanilla'
  | 'forge'
  | 'neoforge'
  | 'spigot'
  | 'purpur'
  | 'ketting'
  | 'mohist'
  | 'youer'
  | 'sponge'
  | 'limbo'
  | 'nanolimbo'
  | 'crucible'
  | 'pufferfish'
  | 'leaf'
  | 'folia'
  | 'quilt'
  | 'custom'
  | 'waterfall'
  | 'bungeecord'
  | 'velocity'
  | 'geysermc';

export type ServerState = 'stopped' | 'starting' | 'running' | 'stopping' | 'error' | 'installing' | 'building';

export interface JavaRelease {
  version: number;
  is_lts: boolean;
  name: string;
}

export interface ExtraPort {
  id: string;
  description: string;
  host_port: number;
  container_port: number;
  protocol: 'tcp' | 'udp';
}

export interface Server {
  id: string;
  name: string;
  server_type: ServerType;
  version: string;
  build: string;
  ram_mb: number;
  cpu_limit: number;
  memory_limit_mb: number;
  host_port: number;
  java_version?: number;
  extra_ports: ExtraPort[];
  container_id: string | null;
  state: ServerState;
  started_at?: string | null;
  uptime_seconds?: number;
  needs_rebuild?: boolean;
  rebuild_reasons?: string[];
  backup_requires_stop?: boolean;
  created_at: string;
  updated_at: string;
}

export interface UserAccess {
  role: 'administrator' | 'operator' | 'viewer' | 'custom';
  permissions: string[];
  all_servers: boolean;
  server_ids: string[];
  disabled: boolean;
}

export interface PermissionDefinition {
  id: string;
  group: string;
  label: string;
  description: string;
  server_scoped: boolean;
}

export interface PermissionCatalog {
  permissions: PermissionDefinition[];
  roles: { id: UserAccess['role']; label: string; description: string; permissions: string[] }[];
  servers: { id: string; name: string }[];
}

export interface Me extends Partial<UserAccess> {
  id: string;
  email: string;
  totp_enabled?: boolean;
  created_at?: string;
}

/** Login answers this, without a session, when the account needs a TOTP code. */
export interface TwoFactorChallenge {
  '2fa_required': true;
}

export type LoginResult = Me | TwoFactorChallenge;

/** go-webauthn wraps the browser options in `publicKey`; binary fields are base64url. */
export interface PasskeyRegistrationBegin {
  registration_id: string;
  options: { publicKey: PublicKeyCredentialCreationOptionsJSON };
}

export interface PasskeyLoginBegin {
  login_id: string;
  options: { publicKey: PublicKeyCredentialRequestOptionsJSON; mediation?: CredentialMediationRequirement };
}

export interface PasskeyMeta {
  id: string;
  name: string;
}

export interface User extends Partial<UserAccess> {
  id: string;
  email: string;
  totp_enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface ServerStatus {
  id: string;
  state: ServerState;
  ram_mb: number;
  host_port: number;
  container_id: string | null;
  started_at?: string | null;
  uptime_seconds?: number;
  needs_rebuild?: boolean;
  rebuild_reasons?: string[];
}

export interface Drive {
  /** Mount point. */
  path: string;
  device: string;
  fs_type: string;
  total_bytes: number;
  used_bytes: number;
  available_bytes: number;
  read_only: boolean;
  /** A boot or EFI partition, which must not hold backups. */
  boot: boolean;
  holds_data: boolean;
  holds_backups: boolean;
  error?: string;
}

export interface BackupDestination {
  path: string;
  default_path: string;
  custom: boolean;
  /** Set when the chosen drive is missing or not responding. */
  error?: string;
  drives: Drive[];
  drives_error?: string;
}

export interface HostCapacity {
  runtime: 'docker' | 'podman' | '';
  cpu_cores: number;
  memory_total_bytes: number;
  usage: {
    cpu_percent: number | null;
    memory_bytes: number;
    net_rx_bytes: number;
    net_tx_bytes: number;
    active_servers: number;
  } | null;
  disk: {
    path: string;
    total_bytes: number;
    used_bytes: number;
    available_bytes: number;
  } | null;
  runtime_error?: string;
  usage_error?: string;
  disk_error?: string;
  drives?: Drive[];
  drives_error?: string;
}

export interface ServerStats {
  server_id: string;
  online: boolean;
  /** Docker-style usage: 100% per core. Divide by cpu_cores for whole-host usage. */
  cpu_percent: number;
  cpu_cores: number;
  cpu_limit: number;
  memory_bytes: number;
  memory_limit_bytes: number;
  memory_percent: number;
  disk_bytes: number;
  disk_read_bytes?: number;
  disk_write_bytes?: number;
  net_rx_bytes: number;
  net_tx_bytes: number;
}

export type PerformanceRange = '1h' | '6h' | '24h' | '7d';
export type PerformanceCollectionMode = 'off' | 'rcon' | 'console';

export interface PerformanceSettings {
  collection_mode: PerformanceCollectionMode;
  last_error?: string;
}

export interface PerformanceSample {
  timestamp: string;
  online: boolean;
  /** Docker-style usage: 100% per core, including previously stored history. */
  cpu_percent: number | null;
  memory_bytes: number | null;
  players: number | null;
  tps: number | null;
  tick_ms: number | null;
}

export interface SparkReport {
  id: string;
  status: 'capturing' | 'completed' | 'failed';
  started_at: string;
  url?: string;
  error?: string;
  existing: boolean;
}

export interface PerformanceHistory {
  settings: PerformanceSettings;
  samples: PerformanceSample[];
  /** Current daemon host logical CPU count; 0 when unavailable. */
  cpu_cores: number;
  start: string;
  end: string;
  resolution_seconds: number;
  interval_seconds: number;
  retention_days: number;
  spark: { available: boolean; source: 'bundled' | 'plugin' | 'mod' | 'unavailable' };
  report: SparkReport | null;
}

export interface ConsoleLine {
  timestamp: string;
  level?: string;
  message: string;
}

export interface VersionInfo {
  version: string;
  build: string;
  display: string;
}

export interface InstallInfo {
  server_id: string;
  installed: boolean;
  version: string | null;
  build: string | null;
}

export interface VersionMeta {
  name: string;
  latest?: string;
}

export interface Settings {
  [key: string]: unknown;
}

export type DiscordEvent = 'server_started' | 'server_stopped' | 'server_crashed' | 'server_error' | 'backup_completed' | 'backup_failed';

export interface DiscordSettings {
  enabled: boolean;
  configured: boolean;
  events: DiscordEvent[];
}

export interface DiscordSettingsInput {
  enabled: boolean;
  webhook_url?: string;
  events: DiscordEvent[];
}

export interface DNSRecord {
  provider?: string;
  server_id: string;
  record_id: string;
  name: string;
  subdomain?: string;
  target: string;
  port: number;
  priority: number;
  weight: number;
  ttl: number;
  zone?: string;
  updated_at: string;
}

export interface DNSConfig {
  provider: string;
  configured: boolean;
  publish: boolean;
  domain: string;
  zone: string;
  has_token: boolean;
  host: string;
  service: string;
  proto: string;
  ttl: number;
  priority: number;
  weight: number;
}

export interface DNSStatusResponse {
  records: DNSRecord[];
  config?: DNSConfig;
  configured: boolean;
}

export interface ServerDNSResponse {
  subdomain?: string;
  provider?: string;
  record: DNSRecord | null;
  configured: boolean;
  domain: string;
  server_id: string;
  server_name: string;
  host_port: number;
  join_address: string;
}

export interface DNSTestResult {
  ok: boolean;
  zone_name?: string;
  status?: string;
  message: string;
}

export interface PublishDNSInput {
  subdomain?: string;
  target?: string;
  port?: number;
  priority?: number;
  weight?: number;
}

export type BackupStatus = 'pending' | 'completed' | 'failed';

export interface BackupRecord {
  id: string;
  server_id: string;
  name: string;
  size_bytes: number;
  location: string;
  status: BackupStatus;
  created_at: string;
  protected?: boolean;
  deleted_at?: string;
  warning?: string;
}

export interface BackupPolicy {
  keep_count: number;
  max_age_days: number;
  trash_retention_days: number;
}

export interface BackupRetentionPreview {
  policy: BackupPolicy;
  to_trash: (BackupRecord & { reason: 'count' | 'age' })[];
  to_purge: BackupRecord[];
  trash_bytes: number;
  purge_bytes: number;
}

export interface BackupCleanupResult { trashed: number; purged: number }

export interface BackupProgress {
  id: string;
  server_id: string;
  operation: 'backup' | 'restore' | 'upload';
  stage: 'scanning' | 'compressing' | 'saving' | 'downloading' | 'extracting' | 'completed' | 'failed';
  percent: number;
  message: string;
  bytes_done?: number;
  bytes_total?: number;
  error?: string;
  updated_at?: string;
}

export interface BackupProgressResponse {
  active: boolean;
  progress?: BackupProgress;
}

export interface TaskProgress {
  id?: string;
  server_id: string;
  operation: string;
  stage: string;
  stage_title?: string;
  stage_index?: number;
  stage_total?: number;
  percent: number;
  message?: string;
  current?: number;
  total?: number;
  bytes_done?: number;
  bytes_total?: number;
  error?: string;
  updated_at?: string;
}

export interface TaskProgressResponse {
  active: boolean;
  progress?: TaskProgress;
}

export interface UsedPortDetail {
  port: number;
  server_id: string;
  server_name: string;
  type: 'host_port' | 'extra_port';
  description?: string;
  protocol?: string;
}

export interface AvailablePortsResponse {
  available: number[];
  pool?: number[];
  used?: UsedPortDetail[];
}

export interface PortCheckResponse {
  port: number;
  in_use: boolean;
  message: string;
}

export interface Player {
  name: string;
}

export interface PlayerCommandArgs {
  reason?: string;
  target?: string;
  item?: string;
  amount?: number;
  mode?: string;
  command?: string;
  nbt?: string;
}

export type PlayerCommandAction =
  | 'kick'
  | 'ban'
  | 'pardon'
  | 'op'
  | 'deop'
  | 'give'
  | 'gamemode'
  | 'tp'
  | 'kill'
  | 'custom';

export interface PlayerList {
  players: Player[];
  source: 'rcon' | 'console';
}

export interface Op {
  uuid: string;
  name: string;
  level: number;
  bypassesPlayerLimit?: boolean;
}

export interface WhitelistEntry {
  uuid: string;
  name: string;
}

export interface Mod {
  name: string;
  file: string;
  enabled: boolean;
  mod_id?: string;
  title?: string;
  version?: string;
  sha1?: string;
  description?: string;
  project_id?: string;
  project_slug?: string;
  provider?: ModProvider;
  release_type?: string;
  catalog_version_id?: string;
}

export interface ModList {
  type: 'mods' | 'plugins';
  items: Mod[];
}

export interface AvailableModJar {
 hashes?: Record<string,string>;
  version_id: string;
  provider?: ModProvider;
  project_id?: string;
  project_slug?: string;
  version_name: string;
  version_number: string;
  filename: string;
  download_url: string;
  size_bytes?: number;
  release_type?: string;
  game_versions?: string[];
  loaders?: string[];
  date_published?: string;
  is_current?: boolean;
}

export interface ServerModUpdateInfo {
  mod_name: string;
  mod_file: string;
  provider: ModProvider;
  project_id?: string;
  project_slug?: string;
  title: string;
  current_version?: string;
  latest_version: string;
  latest_jar: string;
  latest_download_url?: string;
  latest_release_type?: string;
  latest_release_date?: string;
  changelog?: string;
  available_jars?: AvailableModJar[];
}

export interface ServerModUpdatesResponse {
  updates: Record<string, ServerModUpdateInfo>;
  last_checked: string;
  total_mods?: number;
  update_count?: number;
  errors?: string[];
}

export interface ServerUpdateCheck {
  software?: { supported: boolean; available: boolean; latest_version?: string; latest_build?: string; reason?: string };
  mods?: ServerModUpdatesResponse;
  checked_at: string;
  error?: string;
}

export interface UpdateCheckerStatus {
  enabled: boolean;
  running: boolean;
  timezone: string;
  next_check_at?: string;
  last_checked?: string;
  servers: Record<string, ServerUpdateCheck>;
}

export type ModCompatibilityStatus =
  | 'update_available'
  | 'already_compatible'
  | 'not_available'
  | 'untracked';

export interface ModTargetCompatibility {
  mod_name: string;
  mod_file: string;
  title: string;
  provider?: ModProvider;
  project_id?: string;
  project_slug?: string;
  current_version?: string;
  status: ModCompatibilityStatus;
  compatible_version?: string;
  compatible_jar?: string;
  download_url?: string;
  catalog_version_id?: string;
  hashes?: Record<string, string>;
  release_type?: string;
  release_date?: string;
  changelog?: string;
  notes?: string;
}

export interface VersionUpdateReport {
  current_version: string;
  target_version: string;
  server_type: string;
  total_mods: number;
  compatible_count: number;
  update_count: number;
  not_available_count: number;
  untracked_count: number;
  ready_to_update: boolean;
  mods: Record<string, ModTargetCompatibility>;
  last_checked: string;
}

export interface BatchUpdateModItem {
  mod_name: string;
  original: string;
  new_jar: string;
  success: boolean;
  error?: string;
}

export interface BatchUpdateModsResult {
  target_version: string;
  total: number;
  updated: number;
  failed: number;
  items: BatchUpdateModItem[];
}

export type { ModUpdateInfo } from './mod-updates';

export interface ServerProperties {
  content: string;
  exists: boolean;
  file_name?: string;
  server_type?: string;
  revision: string;
}

export interface FileEntry {
  name: string;
  is_directory: boolean;
  size_bytes: number;
  modified_at: string;
}

export interface FileList {
  path: string;
  entries: FileEntry[];
}

export interface FileContent {
  path: string;
  content: string;
  revision: string;
  exists: boolean;
}

export interface FileVersion {
  id: number;
  revision: string;
  size_bytes: number;
  saved_at: string;
  /** This version matches the file on the server. */
  current: boolean;
}

export type FileConflictPolicy = 'fail' | 'keep_both' | 'replace';

/** The result for one item of a copy, move, trash or restore request. */
export interface FileOutcome {
  path: string;
  target?: string;
  trash_id?: string;
  replaced_trash_id?: string;
  status: 'done' | 'conflict' | 'failed';
  code?: string;
  message?: string;
}

export interface TrashEntry {
  id: string;
  path: string;
  is_directory: boolean;
  size_bytes: number;
  deleted_at: string;
}

export interface ServerLogFile {
  path: string;
  name: string;
  size_bytes: number;
  modified_at: string;
  archive: boolean;
}

export interface ServerLogContent {
  path: string;
  entry?: string;
  content: string;
  truncated: boolean;
  limit_bytes: number;
}

export interface UnzipResult {
  ok: boolean;
  count: number;
}

export interface ModrinthSearchHit {
  project_id: string;
  project_type: string;
  slug: string;
  author: string;
  title: string;
  description: string;
  categories: string[];
  display_categories?: string[];
  versions: string[];
  downloads: number;
  follows: number;
  icon_url: string | null;
  date_created: string;
  date_modified: string;
  latest_version: string;
  license: string;
  client_side: 'required' | 'optional' | 'unsupported';
  server_side: 'required' | 'optional' | 'unsupported';
  environment?: string[];
  gallery?: string[];
  color?: number;
}

export interface ModrinthSearchResult {
  hits: ModrinthSearchHit[];
  offset: number;
  limit: number;
  total_hits: number;
}

export interface ModrinthVersionFile {
  hashes?: { sha1?: string; sha512?: string };
  url: string;
  filename: string;
  primary: boolean;
  size: number;
  file_type?: string | null;
}

export interface ModrinthDependency {
  version_id: string | null;
  project_id: string | null;
  file_name: string | null;
  dependency_type: 'required' | 'optional' | 'incompatible' | 'embedded';
}

export interface ModrinthVersion {
  id: string;
  project_id: string;
  author_id: string;
  name: string;
  version_number: string;
  game_versions: string[];
  version_type: 'release' | 'beta' | 'alpha';
  loaders: string[];
  featured: boolean;
  status: string;
  date_published: string;
  downloads: number;
  changelog?: string;
  files: ModrinthVersionFile[];
  dependencies?: ModrinthDependency[];
}

export interface ModrinthProject {
  id: string;
  slug: string;
  project_type?: string;
  title: string;
  description: string;
  body?: string;
  categories: string[];
  client_side: string;
  server_side: string;
  body_url?: string | null;
  issues_url?: string | null;
  source_url?: string | null;
  wiki_url?: string | null;
  discord_url?: string | null;
  icon_url: string | null;
  downloads: number;
  followers: number;
  license?: { id: string; name: string; url: string | null };
}

export type ModProvider = 'modrinth' | 'hangar' | 'spiget' | 'curseforge';

// --- Hangar (PaperMC) ---
export interface HangarPagination {
  count: number;
  limit: number;
  offset: number;
}

export interface HangarNamespace {
  owner: string;
  slug: string;
}

export interface HangarStats {
  views: number;
  downloads: number;
  recentViews: number;
  recentDownloads: number;
  stars: number;
  watchers: number;
}

export interface HangarProject {
  id: number;
  name: string;
  namespace: HangarNamespace;
  stats: HangarStats;
  category: string;
  description: string;
  lastUpdated: string;
  visibility: string;
  avatarUrl: string;
  supportedPlatforms: Record<string, string[]>;
  mainPageContent?: string;
  memberNames?: string[];
}

export interface HangarSearchResult {
  pagination: HangarPagination;
  result: HangarProject[];
}

export interface HangarFileInfo {
  name: string;
  sizeBytes: number;
  sha256Hash: string;
}

export interface HangarPlatformDownload {
  fileInfo?: HangarFileInfo;
  downloadUrl?: string;
  externalUrl?: string | null;
}

export interface HangarVersion {
  id: number;
  projectId: number;
  name: string;
  visibility: string;
  description?: string;
  stats: {
    totalDownloads: number;
    platformDownloads: Record<string, number>;
  };
  author: string;
  channel: {
    name: string;
    color: string;
    description?: string;
  };
  downloads: Record<string, HangarPlatformDownload>;
  platformDependencies: Record<string, string[]>;
  platformDependenciesFormatted?: Record<string, string[]>;
  createdAt: string;
}

export interface HangarVersionsResult {
  pagination: HangarPagination;
  result: HangarVersion[];
}

// --- SpigotMC (via Spiget) ---
export interface SpigetFile {
  type: string;
  size: number;
  sizeUnit: string;
  url: string;
}

export interface SpigetRating {
  count: number;
  average: number;
}

export interface SpigetIcon {
  url: string;
  data?: string;
}

export interface SpigetResource {
  id: number;
  name: string;
  tag: string;
  version: {
    id: number;
    uuid?: string;
  };
  author: {
    id: number;
    name?: string;
  };
  category: {
    id: number;
  };
  rating: SpigetRating;
  downloads: number;
  icon: SpigetIcon;
  releaseDate: number;
  updateDate: number;
  testedVersions?: string[];
  premium?: boolean;
  file?: SpigetFile;
  links?: {
    discussion?: string;
    sourceCode?: string;
    donation?: string;
  };
}

export interface SpigetVersion {
  id: number;
  name: string;
  releaseDate: number;
  resource: number;
  downloads: number;
  rating: SpigetRating;
  uuid?: string;
}

// --- CurseForge ---
export interface CurseForgeFileHash {
  value: string;
  algo: number;
}

export interface CurseForgeFileDependency {
  modId: number;
  relationType: number; // 1 = Embedded, 2 = Optional, 3 = Required, 4 = Tool, 5 = Incompatible, 6 = Include
}

export interface CurseForgeFile {
  id: number;
  gameId: number;
  modId: number;
  isAvailable: boolean;
  displayName: string;
  fileName: string;
  releaseType: number; // 1 = Release, 2 = Beta, 3 = Alpha
  fileStatus: number;
  hashes: CurseForgeFileHash[];
  fileDate: string;
  fileLength: number;
  downloadCount: number;
  downloadUrl: string | null;
  gameVersions: string[];
  dependencies?: CurseForgeFileDependency[];
}

export interface CurseForgeModAuthor {
  id: number;
  name: string;
  url: string;
}

export interface CurseForgeModLogo {
  id: number;
  modId: number;
  title: string;
  description: string;
  thumbnailUrl: string;
  url: string;
}

export interface CurseForgeCategory {
  id: number;
  gameId: number;
  name: string;
  slug: string;
  url: string;
  iconUrl: string;
}

export interface CurseForgeMod {
  id: number;
  gameId: number;
  name: string;
  slug: string;
  links: {
    websiteUrl: string;
    wikiUrl?: string;
    issuesUrl?: string;
    sourceUrl?: string;
  };
  summary: string;
  status: number;
  downloadCount: number;
  isFeatured: boolean;
  primaryCategoryId: number;
  categories: CurseForgeCategory[];
  classId?: number;
  authors: CurseForgeModAuthor[];
  logo?: CurseForgeModLogo;
  dateModified: string;
  dateCreated: string;
  dateReleased: string;
  latestFiles: CurseForgeFile[];
}

export interface CurseForgeSearchResult {
  data: CurseForgeMod[];
  pagination: {
    index: number;
    pageSize: number;
    totalCount: number;
  };
}

export type ModpackFormat = 'modrinth' | 'curseforge' | 'generic';

export interface ModpackManifest {
  format: ModpackFormat;
  name: string;
  version: string;
  summary?: string;
  author?: string;
  minecraft_version: string;
  loader: string;
  loader_version: string;
  total_files: number;
  server_files: number;
  client_only_files: number;
  user_required_files?: string[];
  icon_url?: string;
}

export interface InstalledModpack {
  name: string;
  version: string;
  summary?: string;
  author?: string;
  format: ModpackFormat;
  minecraft_version: string;
  loader: string;
  loader_version: string;
  installed_at: string;
  source: string;
  project_id?: string;
  project_slug?: string;
  installed_files: string[];
  user_required_files?: string[];
  icon_url?: string;
  created_with_modpack?: boolean;
}

export interface InstalledModpackResponse {
  installed: boolean;
  modpack: InstalledModpack | null;
}

export interface InstallModpackOptions {
  source?: string;
  url?: string;
  project_id?: string;
  project_slug?: string;
  version_id?: string;
  auto_configure_server?: boolean;
  created_with_modpack?: boolean;
}

export interface CopyServerInput {
  name: string;
  host_port?: number;
  ram_mb?: number;
  cpu_limit?: number;
  memory_limit_mb?: number;
  include_world?: boolean;
  include_config?: boolean;
  include_plugins?: boolean;
  include_mods?: boolean;
  include_player_data?: boolean;
  include_logs?: boolean;
  custom_excludes?: string[];
}



export type ScheduledAction = 'command' | 'start' | 'stop' | 'restart' | 'backup' | 'chain';
export type BackupTarget = '' | 'local' | 's3';

export interface ScheduleStep {
  action: Exclude<ScheduledAction, 'chain'> | 'delay';
  command?: string;
  backup_target?: BackupTarget;
  delay_seconds?: number;
}

export interface ScheduleInput {
  name: string;
  action: ScheduledAction;
  command: string;
  backup_target: BackupTarget;
  steps?: ScheduleStep[];
  cron: string;
  timezone: string;
  enabled: boolean;
}

export interface ScheduledTask extends ScheduleInput {
  id: string;
  server_id: string;
  next_run_at: string;
  last_run_at: string;
  last_status: '' | 'running' | 'success' | 'failed' | 'skipped';
  last_error: string;
  created_at: string;
  updated_at: string;
}

export interface PanelUpdateStatus {
  build: { commit: string; built_at?: string; dirty: boolean };
  supported: boolean;
  reason?: string;
  latest_commit?: string;
  checked_at?: string;
  available: boolean;
  job?: {
    state: 'queued' | 'running' | 'succeeded' | 'failed';
    started_at: string;
    finished_at?: string;
    message: string;
    progress?: { stage: string; title: string; step: number; total: number };
  };
  log?: string;
}
