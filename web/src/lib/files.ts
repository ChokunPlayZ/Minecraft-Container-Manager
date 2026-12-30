import type { FileEntry } from '../api/types';
import { isNBTFile } from './nbt';

export const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
export const parentPath = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
export const isWithin = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

// A small set of extensions we consider editable text. Everything else opens
// for download instead of loading into the editor.
const TEXT_EXTENSIONS = new Set([
  'txt', 'json', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env',
  'xml', 'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'md', 'sh',
  'bat', 'ps1', 'cmd', 'csv', 'log', 'tsv', 'sql', 'mcmeta', 'mcfunction',
  'lang', 'snbt', 'pem', 'key', 'crt', 'ignore', 'gitignore', 'json5', 'hjson',
]);

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

export const isEditable = (entry: FileEntry) =>
  !entry.is_directory && !isNBTFile(entry.name) && TEXT_EXTENSIONS.has(extensionOf(entry.name));

export const isZip = (entry: FileEntry) => !entry.is_directory && extensionOf(entry.name) === 'zip';

/** The file an NBT editor backup was made from, or null for other files. */
export const nbtBackupSource = (name: string): string | null =>
  /^(.+)\.mcm-nbt-[0-9a-f-]{36}\.bak$/i.exec(name)?.[1] ?? null;

export type FileSort = { key: 'name' | 'size' | 'modified'; descending: boolean };

/** Folders always come first. Without a sort, the server's order is kept. */
export function sortEntries(entries: FileEntry[], sort: FileSort | null): FileEntry[] {
  if (!sort) return entries;
  const byName = (a: FileEntry, b: FileEntry) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  const compare = {
    name: byName,
    size: (a: FileEntry, b: FileEntry) => (a.is_directory ? 0 : a.size_bytes - b.size_bytes) || byName(a, b),
    modified: (a: FileEntry, b: FileEntry) => Date.parse(a.modified_at) - Date.parse(b.modified_at) || byName(a, b),
  }[sort.key];
  return [...entries].sort((a, b) =>
    Number(b.is_directory) - Number(a.is_directory) || (sort.descending ? -compare(a, b) : compare(a, b)));
}

/** Shortcuts to common folders, shown only for those the server has. */
export const PLACES = [
  { label: 'Configs', folder: 'config' },
  { label: 'Plugins', folder: 'plugins' },
  { label: 'Mods', folder: 'mods' },
  { label: 'World', folder: 'world' },
  { label: 'Logs', folder: 'logs' },
] as const;
