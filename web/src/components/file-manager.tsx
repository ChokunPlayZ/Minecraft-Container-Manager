import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  Archive, ArrowDown, ArrowLeft, ArrowUp, ArchiveRestore, Copy, Database, Download, File, FileArchive, FilePlus2,
  FileText, Folder, FolderInput, FolderPlus, Globe, History, Layers, Loader2, MoreHorizontal, Pencil, Plus, RefreshCw,
  RotateCcw, Search, TextCursorInput, Trash2, Upload, X,
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import type { FileEntry, FileOutcome, Server } from '../api/types';
import { usePermissions } from '../lib/auth';
import {
  baseName, extensionOf, isEditable, isZip, joinPath, nbtBackupSource, parentPath, PLACES, sortEntries, type FileSort,
} from '../lib/files';
import { formatBytes } from '../lib/formatters';
import { isNBTFile } from '../lib/nbt';
import { describeFormat, toEditorText } from '../lib/text-format';
import { cn } from '../lib/utils';
import { FileConflictDialog } from './file-conflict-dialog';
import { CodeEditor } from './files/code-editor';
import { FolderTree } from './files/folder-tree';
import { HistoryDialog } from './files/history-dialog';
import { RecoveryDialog } from './files/recovery-dialog';
import { ReviewDialog } from './files/review-dialog';
import { TransferDialog } from './files/transfer-dialog';
import { draftContent, isDirty, useFileBuffers, type FileBuffer } from './files/use-file-buffers';
import { NBTEditor } from './nbt-editor';
import { Button } from './ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuTrigger } from './ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './ui/dropdown-menu';
import { Input } from './ui/input';
import { useModal } from './ui/modal';
import { ProgressBar } from './ui/progress';

type Listing = { path: string; entries: FileEntry[]; failed?: boolean };
const NO_ENTRIES: FileEntry[] = [];

/** The folder and file shown, as kept in the page address. */
export interface FileLocation {
  path?: string;
  file?: string;
}

type MenuAction = { label: string; icon: ComponentType; onSelect: () => void; disabled?: boolean; destructive?: boolean } | null;

/** Renders the same actions in context and dropdown menus. Null separates groups. */
function MenuActions({ actions, Item, Separator }: {
  actions: MenuAction[];
  Item: ComponentType<{ className?: string; disabled?: boolean; onSelect?: () => void; children?: ReactNode }>;
  Separator: ComponentType;
}) {
  return actions.map((action, index) => action ? (
    <Item key={action.label} disabled={action.disabled} onSelect={action.onSelect} className={action.destructive ? 'text-destructive focus:text-destructive' : undefined}>
      <action.icon />{action.label}
    </Item>
  ) : <Separator key={index} />);
}

function EntryIcon({ entry }: { entry: FileEntry }) {
  if (entry.is_directory) return <Folder className="h-4 w-4 shrink-0 text-amber-600" />;
  if (isNBTFile(entry.name)) return <Database className="h-4 w-4 shrink-0 text-primary" />;
  if (isEditable(entry)) return <FileText className="h-4 w-4 shrink-0 text-sky-600" />;
  if (isZip(entry)) return <FileArchive className="h-4 w-4 shrink-0 text-sky-600" />;
  return <File className="h-4 w-4 shrink-0 text-muted-foreground" />;
}

const errorText = (err: unknown, fallback: string) => (err instanceof ApiError ? err.detail : fallback);
const countItems = (count: number) => `${count} ${count === 1 ? 'item' : 'items'}`;

export function FileManager({ server, location, onLocationChange, onDirtyChange, onNBTDirtyChange }: {
  server: Server;
  location?: FileLocation;
  onLocationChange?: (location: FileLocation, options: { replace: boolean }) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onNBTDirtyChange?: (dirty: boolean) => void;
}) {
  const can = usePermissions();
  const canWrite = can('files.write', server.id);
  const canDelete = can('files.delete', server.id);
  const { confirm, prompt, dialog } = useModal();

  const linkedFile = location?.file ?? '';
  const linkedFolder = location?.path ?? parentPath(linkedFile);
  const [nbtPath, setNBTPath] = useState<string | null>(linkedFile && isNBTFile(linkedFile) ? linkedFile : null);
  const [cwd, setCwd] = useState(linkedFolder);
  const [listing, setListing] = useState<Listing | null>(null);
  // Entries only count for the folder they were listed from, so actions can
  // never pair one folder's names with another folder's path.
  const loading = listing?.path !== cwd;
  const entries = listing && !loading ? listing.entries : NO_ENTRIES;
  const cwdRef = useRef(cwd);
  const listRequest = useRef(0);
  // Every folder listed so far, for the tree.
  const [folders, setFolders] = useState<Record<string, FileEntry[]>>({});
  const foldersRef = useRef(folders);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; undo?: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadStats, setUploadStats] = useState<{ fileName: string; loaded: number; total: number } | null>(null);
  const [activeTask, setActiveTask] = useState<{ title: string; subtext?: string; percent?: number; showPercent?: boolean } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [showUrlInput, setShowUrlInput] = useState(false);
  const [url, setUrl] = useState('');
  const [urlName, setUrlName] = useState('');

  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<FileSort | null>(null);
  const [selectedNames, setSelectedNames] = useState<Set<string>>(new Set());
  const selectionAnchor = useRef<string | null>(null);
  const visible = sortEntries(filter ? entries.filter((entry) => entry.name.toLowerCase().includes(filter.trim().toLowerCase())) : entries, sort);
  // Entries hidden by the filter are never acted on.
  const selected = visible.filter((entry) => selectedNames.has(entry.name));

  const files = useFileBuffers(server.id, linkedFile && !isNBTFile(linkedFile) ? linkedFile : null);
  const { buffers, active } = files;
  const saving = buffers.some((buffer) => buffer.saving);
  const activeDirty = active !== null && isDirty(active);
  // On small screens the list and the editor take turns.
  const [showEditor, setShowEditor] = useState(!!linkedFile);
  const [finding, setFinding] = useState(false);
  const [reviewId, setReviewId] = useState<number | null>(null);
  const [historyId, setHistoryId] = useState<number | null>(null);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [transfer, setTransfer] = useState<{ operation: 'copy' | 'move'; paths: string[] } | null>(null);

  const anyDirty = buffers.some(isDirty);
  useEffect(() => {
    onDirtyChange?.(anyDirty);
    return () => onDirtyChange?.(false);
  }, [anyDirty, onDirtyChange]);

  // Keep the page address and the workspace showing the same place. Addresses
  // this component asked for come back as props; anything else is navigation.
  const file = nbtPath ?? (active && !active.isNew ? active.path : '');
  const stateKey = JSON.stringify([cwd, file]);
  const linkKey = JSON.stringify([linkedFolder, linkedFile]);
  const syncedKey = useRef(linkKey);
  const requestedKeys = useRef<string[]>([]);
  useEffect(() => {
    if (!onLocationChange || stateKey === syncedKey.current) return;
    const replace = JSON.parse(syncedKey.current)[0] === cwd;
    syncedKey.current = stateKey;
    requestedKeys.current.push(stateKey);
    onLocationChange({ path: cwd || undefined, file: file || undefined }, { replace });
  }, [stateKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const requested = requestedKeys.current.indexOf(linkKey);
    if (requested >= 0) {
      requestedKeys.current.splice(0, requested + 1);
      return;
    }
    if (!location || linkKey === syncedKey.current) return;
    syncedKey.current = linkKey;
    setHistoryId(null);
    setReviewId(null);
    openFolder(linkedFolder);
    setNBTPath(isNBTFile(linkedFile) ? linkedFile : null);
    setShowEditor(!!linkedFile);
    if (linkedFile && !isNBTFile(linkedFile)) void files.open(linkedFile);
    else files.activate(null);
  }, [linkKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const unsub = api.subscribeTaskEvents(server.id, (p) => {
      if (p.operation !== 'archive') return;
      if (p.stage === 'completed') {
        setActiveTask({ title: p.stage_title || 'Compression Complete', subtext: p.message, percent: 100, showPercent: true });
        setTimeout(() => setActiveTask((curr) => (curr?.percent === 100 ? null : curr)), 800);
      } else if (p.stage === 'failed') {
        setActiveTask({ title: 'Compression Failed', subtext: p.error || p.message, percent: 100, showPercent: false });
      } else {
        const size = p.bytes_total && p.bytes_total > 0 ? `${formatBytes(p.bytes_done || 0)} / ${formatBytes(p.bytes_total)} • ` : '';
        setActiveTask({ title: p.stage_title || 'Compressing Files', subtext: `${size}${p.message || ''}`, percent: p.percent, showPercent: true });
      }
    });
    return unsub;
  }, [server.id]);

  const rememberFolder = useCallback((path: string, next: FileEntry[]) => {
    foldersRef.current = { ...foldersRef.current, [path]: next };
    setFolders(foldersRef.current);
  }, []);

  const load = useCallback(async () => {
    // A save that finishes after the user has moved on still holds the old folder.
    if (cwd !== cwdRef.current) return;
    const request = ++listRequest.current;
    setError(null);
    try {
      const res = await api.listFiles(server.id, cwd);
      if (request !== listRequest.current) return;
      const nextEntries = res.entries ?? [];
      setListing({ path: cwd, entries: nextEntries });
      rememberFolder(cwd, nextEntries);
      setSelectedNames((previous) => new Set(nextEntries.filter((entry) => previous.has(entry.name)).map((entry) => entry.name)));
    } catch (err) {
      if (request !== listRequest.current) return;
      setListing((previous) => previous?.path === cwd ? previous : { path: cwd, entries: [], failed: true });
      setError(errorText(err, 'Failed to load files'));
    }
  }, [server.id, cwd, rememberFolder]);

  useEffect(() => {
    setSelectedNames(new Set());
    setFilter('');
    selectionAnchor.current = null;
    void load();
  }, [load]);

  /** Lists a folder for the tree only. The browser reports its own errors. */
  const loadTreeFolder = useCallback(async (path: string) => {
    try {
      rememberFolder(path, (await api.listFiles(server.id, path)).entries ?? []);
    } catch {
      rememberFolder(path, []);
    }
  }, [server.id, rememberFolder]);

  // Reveal the current folder in the tree, including after following a link.
  useEffect(() => {
    if (!cwd) return;
    const parts = cwd.split('/');
    const ancestors = parts.map((_, index) => parts.slice(0, index).join('/'));
    setExpanded((previous) => new Set([...previous, ...ancestors.slice(1), cwd]));
    for (const path of ancestors) if (!foldersRef.current[path]) void loadTreeFolder(path);
  }, [cwd, loadTreeFolder]);

  function toggleFolder(path: string) {
    if (!expanded.has(path) && !folders[path]) void loadTreeFolder(path);
    setExpanded((previous) => {
      const next = new Set(previous);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }

  /** Reloads the current folder, plus others the tree shows that also changed. */
  async function refresh(...changed: string[]) {
    await Promise.all([
      load(),
      ...[...new Set(changed)].filter((path) => path !== cwdRef.current && foldersRef.current[path]).map(loadTreeFolder),
    ]);
  }

  async function run(action: () => Promise<unknown>, ...changed: string[]): Promise<boolean> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      await refresh(...changed);
      return true;
    } catch (err) {
      setError(errorText(err, 'Action failed'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function openFolder(path: string) {
    cwdRef.current = path;
    setCwd(path);
  }

  function openText(path: string) {
    setShowEditor(true);
    return files.open(path);
  }

  function openNBT(path: string) {
    setNBTPath(path);
  }

  function openEntry(entry: FileEntry) {
    const path = joinPath(cwd, entry.name);
    if (entry.is_directory) openFolder(path);
    else if (isNBTFile(entry.name)) openNBT(path);
    else if (isEditable(entry)) void openText(path);
    else void handleDownload(entry);
  }

  async function newFile() {
    const name = (await prompt('New file name (e.g. ops.json):', 'new-file.txt', { title: 'New file' }))?.trim();
    if (!name) return;
    setShowEditor(true);
    files.create(joinPath(cwd, name));
  }

  async function closeFile(buffer: FileBuffer) {
    if (buffer.saving) return;
    if (isDirty(buffer) && !(await confirm(`Discard unsaved changes in "${buffer.path}"?`, { title: 'Discard changes', confirmLabel: 'Discard', destructive: true }))) return;
    files.close([buffer.id]);
    if (buffers.length === 1) setShowEditor(false);
  }

  function review() {
    if (!active || !isDirty(active) || !canWrite || busy || active.saving) return;
    setNotice(null);
    setReviewId(active.id);
  }

  async function save(buffer: FileBuffer, expectedRevision?: string) {
    if (await files.save(buffer.id, expectedRevision)) {
      setReviewId(null);
      setNotice({ text: `Saved ${buffer.path}.${server.state === 'running' ? ' Most settings apply after a restart.' : ''}` });
      await refresh(parentPath(buffer.path));
    }
  }

  // Save from anywhere in the workspace, instead of the browser saving the page.
  const reviewRef = useRef(review);
  reviewRef.current = review;
  const editing = active !== null && nbtPath === null;
  useEffect(() => {
    if (!editing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      if (!document.querySelector('[role="dialog"]')) reviewRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [editing]);

  async function handleUpload(uploads: File[]) {
    const existing = uploads.filter((upload) => entries.some((entry) => entry.name === upload.name));
    if (existing.length > 0 && !(await confirm(
      `These files already exist in this folder and will be replaced. This cannot be undone.\n\n${existing.map((upload) => upload.name).join('\n')}`,
      { title: 'Replace existing files', confirmLabel: `Replace ${countItems(existing.length)}`, destructive: true },
    ))) return;
    const totalBytes = uploads.reduce((total, upload) => total + upload.size, 0);
    const fileName = uploads.length === 1 ? uploads[0].name : `${uploads.length} files (${formatBytes(totalBytes)})`;
    setUploadProgress(0);
    setUploadStats({ fileName, loaded: 0, total: totalBytes });
    await run(async () => {
      const saved = await api.uploadFiles(server.id, uploads, cwd, (done, total) => {
        setUploadProgress(total > 0 ? Math.round((done / total) * 100) : 0);
        setUploadStats({ fileName, loaded: done, total });
      });
      files.refreshPaths(saved.map((entry) => joinPath(cwd, entry.name)));
    });
    setUploadProgress(null);
    setUploadStats(null);
  }

  async function handleDownload(entry: FileEntry) {
    try {
      const blob = await api.downloadFile(server.id, joinPath(cwd, entry.name));
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = entry.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(a.href);
    } catch (err) {
      setError(errorText(err, 'Download failed'));
    }
  }

  function selectEntry(name: string, modifiers: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) {
    if (busy) return;
    const anchorIndex = visible.findIndex((entry) => entry.name === selectionAnchor.current);
    const targetIndex = visible.findIndex((entry) => entry.name === name);
    if (modifiers.shiftKey && anchorIndex >= 0 && targetIndex >= 0) {
      const range = visible.slice(Math.min(anchorIndex, targetIndex), Math.max(anchorIndex, targetIndex) + 1);
      setSelectedNames((previous) => new Set([
        ...(modifiers.ctrlKey || modifiers.metaKey ? previous : []),
        ...range.map((entry) => entry.name),
      ]));
      return;
    }
    selectionAnchor.current = name;
    setSelectedNames((prev) => {
      if (!modifiers.ctrlKey && !modifiers.metaKey) return new Set([name]);
      const next = new Set(prev);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  }

  function selectContextEntry(name: string) {
    if (busy || selectedNames.has(name)) return;
    selectionAnchor.current = name;
    setSelectedNames(new Set([name]));
  }

  function toggleSelectAll() {
    selectionAnchor.current = null;
    setSelectedNames(new Set(selected.length === visible.length ? [] : visible.map((entry) => entry.name)));
  }

  function toggleSort(key: FileSort['key']) {
    selectionAnchor.current = null;
    setSort((previous) => (previous?.key !== key ? { key, descending: false } : previous.descending ? null : { key, descending: true }));
  }

  async function archive(targets: FileEntry[]) {
    if (targets.length === 0) return;
    const single = targets.length === 1 ? targets[0] : null;
    const zipName = (await prompt(
      single ? `Create zip archive for "${single.name}":` : `Enter name for zip archive (${targets.length} items selected):`,
      single ? `${single.name}.zip` : 'archive.zip',
      { title: 'Create Zip Archive', confirmLabel: 'Create Zip' },
    ))?.trim();
    if (!zipName) return;
    setActiveTask({ title: `Compressing ${zipName}...`, subtext: `Scanning ${single?.name ?? countItems(targets.length)}...`, percent: 0, showPercent: true });
    const sources = targets.map((entry) => joinPath(cwd, entry.name));
    const created = await run(() => (single
      ? api.archiveFile(server.id, sources[0], zipName, cwd)
      : api.archiveFiles(server.id, sources, cwd, zipName)));
    if (created) {
      setSelectedNames(new Set());
      setTimeout(() => setActiveTask((curr) => (curr?.percent === 100 ? null : curr)), 600);
    } else {
      setActiveTask(null);
    }
  }

  async function handleUnzip(entry: FileEntry) {
    const choice = await prompt(
      `Extract "${entry.name}" into folder (leave empty to extract in current folder):`,
      entry.name.replace(/\.zip$/i, ''),
      { title: 'Unzip Archive', confirmLabel: 'Extract' },
    );
    if (choice === null) return;
    const dest = choice.trim() ? joinPath(cwd, choice.trim()) : cwd;
    setActiveTask({ title: `Extracting ${entry.name}...`, subtext: `Unzipping contents into ${dest || 'current directory'}` });
    await run(() => api.unzipFile(server.id, joinPath(cwd, entry.name), dest), dest);
    setActiveTask(null);
  }

  async function handleRename(entry: FileEntry) {
    const name = (await prompt(`Rename "${entry.name}" to:`, entry.name, { title: 'Rename item', confirmLabel: 'Rename' }))?.trim();
    if (!name || name === entry.name) return;
    const from = joinPath(cwd, entry.name);
    await run(async () => {
      await api.renameFile(server.id, from, name);
      files.movePath(from, joinPath(cwd, name));
    });
  }

  async function moveToTrash(targets: FileEntry[]) {
    if (!canDelete || busy || saving || targets.length === 0) return;
    const paths = targets.map((entry) => joinPath(cwd, entry.name));
    const single = targets.length === 1 ? targets[0] : null;
    const unsaved = files.within(paths).filter(isDirty);
    const message = [
      single
        ? `Move "${single.name}" to the trash? You can restore it from Recovery.`
        : `Move ${targets.length} selected items to the trash? You can restore them from Recovery.\n\n${targets.map((entry) => entry.name).join('\n')}`,
      ...unsaved.map((buffer) => `Unsaved changes in "${buffer.path}" will also be discarded.`),
    ].join('\n\n');
    if (!(await confirm(message, { title: 'Move to trash', confirmLabel: single ? 'Move to trash' : `Move ${targets.length} items`, destructive: true }))) return;
    let results: FileOutcome[] = [];
    await run(async () => {
      results = (await api.trashFiles(server.id, paths)).results;
      const done = results.filter((result) => result.status === 'done');
      files.close(files.within(done.map((result) => result.path)).map((buffer) => buffer.id));
    });
    reportOutcomes(results, 'Moved', 'to the trash', 'Could not delete', true);
  }

  function reportOutcomes(results: FileOutcome[], verb: string, suffix: string, failure: string, undoable = false) {
    const done = results.filter((result) => result.status === 'done');
    const failed = results.filter((result) => result.status !== 'done');
    if (done.length > 0) {
      setNotice({
        text: `${verb} ${done.length === 1 ? `"${baseName(done[0].path)}"` : countItems(done.length)} ${suffix}.`,
        undo: undoable && canWrite ? done.flatMap((result) => result.trash_id ?? []) : undefined,
      });
    }
    if (failed.length > 0) {
      setError(`${failure} ${failed.length} of ${results.length} items. ${failed.map((result) => `${baseName(result.path)}: ${result.message}`).join('; ')}`);
    }
  }

  async function undoTrash(ids: string[]) {
    let results: FileOutcome[] = [];
    await run(async () => { results = (await api.restoreTrash(server.id, ids)).results; });
    reportOutcomes(results, 'Restored', 'from the trash', 'Could not restore');
  }

  function replacementError(paths: string[]) {
    const dirtyTarget = files.within(paths).find(isDirty);
    return dirtyTarget ? 'Finish or discard the unsaved edits in "' + dirtyTarget.path + '" before replacing it.' : null;
  }

  function handleTransferResults(operation: 'copy' | 'move', results: FileOutcome[]) {
    const done = results.filter((result) => result.status === 'done' && result.target);
    if (operation === 'move') {
      for (const result of done) files.movePath(result.path, result.target!);
    } else {
      files.refreshPaths(done.map((result) => result.target!));
    }
    // The dialog shows what failed, so only successes are reported here.
    if (done.length > 0) {
      reportOutcomes(done, operation === 'copy' ? 'Copied' : 'Moved', `to /${parentPath(done[0].target!)}`, '');
      void refresh(...done.map((result) => parentPath(result.target!)));
    }
  }

  async function restoreNBTBackup(entry: FileEntry, original: string) {
    if (!(await confirm(
      `Restore "${original}" from this backup? The current file moves to the trash, and the backup stays here. The server must be stopped.`,
      { title: 'Restore NBT backup', confirmLabel: 'Restore' },
    ))) return;
    let results: FileOutcome[] = [];
    await run(async () => {
      results = (await api.transferFiles(server.id, 'copy', { paths: [joinPath(cwd, entry.name)], dest: cwd, name: original, on_conflict: 'replace' })).results;
    });
    reportOutcomes(results, 'Restored', `to ${original}`, 'Could not restore');
  }

  async function handleMkdir() {
    const name = (await prompt('New folder name:', '', { title: 'New folder' }))?.trim();
    if (name) await run(() => api.mkdir(server.id, joinPath(cwd, name)));
  }

  async function handleDownloadFromUrl() {
    const trimmed = url.trim();
    if (!trimmed) return;
    setActiveTask({ title: 'Downloading file from URL...', subtext: trimmed });
    if (await run(() => api.downloadFromUrl(server.id, trimmed, cwd, urlName.trim() || undefined))) {
      setUrl('');
      setUrlName('');
      setShowUrlInput(false);
    }
    setActiveTask(null);
  }

  async function openHistory(path: string) {
    const id = await openText(path);
    setHistoryId(id);
  }

  const startTransfer = (operation: 'copy' | 'move', targets: FileEntry[]) =>
    setTransfer({ operation, paths: targets.map((entry) => joinPath(cwd, entry.name)) });

  // A save in flight under the old path would recreate the old file.
  const canMove = canWrite && !busy && !saving;
  const createActions: MenuAction[] = [
    { label: 'New file', icon: FilePlus2, onSelect: () => void newFile(), disabled: !canWrite || busy },
    { label: 'New folder', icon: FolderPlus, onSelect: () => void handleMkdir(), disabled: !canWrite || busy },
    { label: 'Download from URL', icon: Globe, onSelect: () => setShowUrlInput(true), disabled: !canWrite || busy },
  ];
  const selectionActions: MenuAction[] = [
    { label: `Zip selected (${selected.length})`, icon: Archive, onSelect: () => void archive(selected), disabled: !canWrite || busy },
    { label: `Copy selected (${selected.length})`, icon: Copy, onSelect: () => startTransfer('copy', selected), disabled: !canWrite || busy },
    { label: `Move selected (${selected.length})`, icon: FolderInput, onSelect: () => startTransfer('move', selected), disabled: !canMove },
    null,
    { label: `Move to trash (${selected.length})`, icon: Trash2, onSelect: () => void moveToTrash(selected), disabled: !canDelete || busy || saving, destructive: true },
  ];

  function entryActions(entry: FileEntry): MenuAction[] {
    const path = joinPath(cwd, entry.name);
    const backupOf = entry.is_directory ? null : nbtBackupSource(entry.name);
    const actions: (MenuAction | false)[] = [
      entry.is_directory && { label: 'Open folder', icon: Folder, onSelect: () => openFolder(path), disabled: busy },
      !entry.is_directory && isNBTFile(entry.name) && { label: 'Open as NBT', icon: Database, onSelect: () => openNBT(path), disabled: busy },
      isEditable(entry) && { label: canWrite ? 'Edit' : 'View', icon: Pencil, onSelect: () => void openText(path), disabled: busy },
      isEditable(entry) && { label: 'Version history', icon: History, onSelect: () => void openHistory(path), disabled: busy },
      !entry.is_directory && !isEditable(entry) && !isNBTFile(entry.name) && !isZip(entry) && { label: 'Open as text', icon: FileText, onSelect: () => void openText(path), disabled: busy },
      !entry.is_directory && { label: 'Download', icon: Download, onSelect: () => void handleDownload(entry), disabled: busy },
      backupOf !== null && { label: `Restore ${backupOf}`, icon: RotateCcw, onSelect: () => void restoreNBTBackup(entry, backupOf), disabled: !canMove },
      null,
      isZip(entry)
        ? { label: 'Unzip archive', icon: Layers, onSelect: () => void handleUnzip(entry), disabled: !canWrite || busy }
        : { label: 'Archive as zip', icon: Archive, onSelect: () => void archive([entry]), disabled: !canWrite || busy },
      { label: 'Copy to…', icon: Copy, onSelect: () => startTransfer('copy', [entry]), disabled: !canWrite || busy },
      { label: 'Move to…', icon: FolderInput, onSelect: () => startTransfer('move', [entry]), disabled: !canMove },
      { label: 'Rename', icon: TextCursorInput, onSelect: () => void handleRename(entry), disabled: !canMove },
      null,
      { label: 'Move to trash', icon: Trash2, onSelect: () => void moveToTrash([entry]), disabled: !canDelete || busy || saving, destructive: true },
    ];
    return actions.filter((action) => action !== false);
  }

  const segments = cwd ? cwd.split('/') : [];
  const rootFolders = (folders[''] ?? []).filter((entry) => entry.is_directory).map((entry) => entry.name);
  const places = PLACES.filter(({ folder }) => rootFolders.includes(folder));
  const hasEditor = buffers.length > 0;

  const sortHeader = (key: FileSort['key'], label: string, className = '') => (
    <button
      type="button"
      aria-label={`Sort by ${label.toLowerCase()}${sort?.key === key ? `, ${sort.descending ? 'descending' : 'ascending'}` : ''}`}
      onClick={() => toggleSort(key)}
      className={cn('inline-flex items-center gap-1 rounded hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring', className)}
    >
      {label}{sort?.key === key && (sort.descending ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}
    </button>
  );

  return (
    <>
      {/* The workspace stays mounted behind the NBT editor to keep unsaved text. */}
      {nbtPath && <NBTEditor key={nbtPath} serverId={server.id} path={nbtPath} state={server.state} onDirtyChange={onNBTDirtyChange} onClose={() => { setNBTPath(null); void load(); }} />}
      {dialog}
      {active && reviewId === active.id && !active.conflict && (
        <ReviewDialog
          path={active.path}
          before={active.base}
          after={draftContent(active)}
          isNew={active.isNew}
          busy={active.saving}
          error={active.error}
          onCancel={() => setReviewId(null)}
          onSave={() => void save(active)}
        />
      )}
      {active?.conflict && (
        <FileConflictDialog
          key={active.conflict.revision}
          current={{ ...active.conflict, content: toEditorText(active.conflict.content) }}
          content={active.text}
          busy={active.saving}
          error={active.error}
          onCancel={() => { files.dismissConflict(active.id); setReviewId(null); }}
          onReload={() => { files.useServerVersion(active.id, active.conflict!); setReviewId(null); }}
          onOverwrite={() => void save(active, active.conflict!.revision)}
        />
      )}
      {active && historyId === active.id && active.revision !== null && !active.isNew && (
        <HistoryDialog
          serverId={server.id}
          path={active.path}
          draft={draftContent(active)}
          unsaved={activeDirty}
          canRestore={canWrite && !active.saving}
          onRestore={(content) => { files.replaceDraft(active.id, content); setHistoryId(null); setReviewId(active.id); }}
          onClose={() => setHistoryId(null)}
        />
      )}
      {recoveryOpen && (
        <RecoveryDialog
          serverId={server.id}
          canWrite={canWrite}
          canDelete={canDelete}
          rootFolders={rootFolders}
          onOpenFolder={(path) => { setRecoveryOpen(false); setShowEditor(false); openFolder(path); }}
          replacementError={replacementError}
          onRestored={(path) => { files.refreshPaths([path]); void refresh(parentPath(path)); }}
          onClose={() => setRecoveryOpen(false)}
        />
      )}
      {transfer && (
        <TransferDialog
          serverId={server.id}
          operation={transfer.operation}
          paths={transfer.paths}
          initialFolder={cwd}
          replacementError={replacementError}
          onResults={(results) => handleTransferResults(transfer.operation, results)}
          onClose={() => setTransfer(null)}
        />
      )}

      <div hidden={nbtPath !== null} className="@container space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="section-heading">Files</h2>
            <p className="mt-1 text-sm text-muted-foreground">Browse server files and edit configuration.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              aria-label="Upload files"
              className="hidden"
              onChange={(event) => {
                const uploads = Array.from(event.target.files ?? []);
                if (uploads.length) void handleUpload(uploads);
                event.target.value = '';
              }}
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="outline" size="sm" disabled={!canWrite || busy}><Plus />New</Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="[&_svg]:size-4"><MenuActions actions={createActions} Item={DropdownMenuItem} Separator={DropdownMenuSeparator} /></DropdownMenuContent>
            </DropdownMenu>
            <Button size="sm" onClick={() => fileInputRef.current?.click()} disabled={!canWrite || busy}><Upload />Upload</Button>
            <Button variant="outline" size="sm" onClick={() => setRecoveryOpen(true)} disabled={busy}><ArchiveRestore />Recovery</Button>
            <Button variant="ghost" size="icon" className="h-9 w-9" onClick={() => void load()} disabled={busy} title="Refresh" aria-label="Refresh"><RefreshCw /></Button>
          </div>
        </div>

        {showUrlInput && (
          <div className="flex flex-col gap-2 rounded-md border p-3 @xl:flex-row">
            <Input aria-label="File URL" placeholder="https://example.com/file.jar" value={url} onChange={(event) => setUrl(event.target.value)} />
            <Input aria-label="Download filename" placeholder="Optional filename" className="@xl:w-64" value={urlName} onChange={(event) => setUrlName(event.target.value)} />
            <div className="flex gap-2">
              <Button onClick={() => void handleDownloadFromUrl()} disabled={!canWrite || busy || !url.trim()}>Download</Button>
              <Button variant="ghost" onClick={() => setShowUrlInput(false)}>Cancel</Button>
            </div>
          </div>
        )}

        {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
        {notice && (
          <div role="status" className="flex items-center justify-between gap-3 rounded-md border bg-muted/40 px-3 py-2 text-sm">
            <span className="min-w-0 break-words">{notice.text}</span>
            <span className="flex shrink-0 gap-1">
              {!!notice.undo?.length && <Button variant="outline" size="sm" disabled={busy} onClick={() => void undoTrash(notice.undo!)}>Undo</Button>}
              <Button variant="ghost" size="icon" className="h-9 w-9" aria-label="Dismiss" onClick={() => setNotice(null)}><X /></Button>
            </span>
          </div>
        )}

        {activeTask && (
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-3.5">
            <ProgressBar
              value={activeTask.percent}
              label={<span className="flex items-center gap-2 font-medium"><Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />{activeTask.title}</span>}
              subtext={activeTask.subtext}
              showPercent={activeTask.showPercent ?? activeTask.percent !== undefined}
            />
          </div>
        )}
        {uploadProgress !== null && (
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-3.5">
            <ProgressBar
              value={uploadProgress}
              label={<span className="flex min-w-0 items-center gap-2 font-medium"><Upload className="h-4 w-4 shrink-0 text-primary" /><span className="truncate">Uploading {uploadStats?.fileName || 'files'}...</span></span>}
              subtext={uploadStats && uploadStats.total > 0 ? `${formatBytes(uploadStats.loaded)} / ${formatBytes(uploadStats.total)}` : undefined}
            />
          </div>
        )}

        <div className={`grid overflow-hidden rounded-lg border bg-card @3xl:h-[72vh] @3xl:min-h-[32rem] ${hasEditor
          ? '@3xl:grid-cols-[minmax(0,17rem)_minmax(0,1fr)] @4xl:grid-cols-[11rem_minmax(0,17rem)_minmax(0,1fr)]'
          : '@3xl:grid-cols-[13rem_minmax(0,1fr)]'}`}
        >
          {/* Places and folders */}
          <nav aria-label="Places and folders" className={`min-h-0 overflow-y-auto border-b bg-muted/30 p-2 @3xl:border-b-0 @3xl:border-r ${showEditor && hasEditor ? 'hidden' : ''} ${hasEditor ? '@3xl:hidden @4xl:block' : '@3xl:block'}`}>
            {places.length > 0 && <>
              <h3 className="hidden px-2 pb-1 pt-1 text-xs font-medium text-muted-foreground @3xl:block">Places</h3>
              <div className="flex gap-1 overflow-x-auto @3xl:mb-3 @3xl:flex-col">
                {places.map(({ label, folder }) => (
                  <button
                    key={folder}
                    type="button"
                    disabled={busy}
                    aria-current={cwd === folder ? 'location' : undefined}
                    onClick={() => openFolder(folder)}
                    className={`h-8 shrink-0 rounded-md px-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${cwd === folder ? 'bg-accent font-medium text-accent-foreground' : 'hover:bg-accent/50'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </>}
            <div className="hidden @3xl:block">
              <h3 className="px-2 pb-1 text-xs font-medium text-muted-foreground">Folders</h3>
              <FolderTree folders={folders} expanded={expanded} current={cwd} disabled={busy} onOpen={openFolder} onToggle={toggleFolder} />
            </div>
          </nav>

          {/* Folder contents */}
          <section aria-label="Folder contents" className={`min-h-0 min-w-0 flex-col @3xl:flex ${showEditor && hasEditor ? 'hidden' : 'flex'} ${hasEditor ? '@3xl:border-r' : ''}`}>
            <div className="flex min-w-0 flex-wrap items-center gap-0.5 border-b px-2 py-2 text-sm">
              <button type="button" disabled={busy} onClick={() => openFolder('')} className="rounded px-1.5 py-0.5 font-medium text-muted-foreground hover:bg-secondary hover:text-foreground">server root</button>
              {segments.map((segment, index) => (
                <span key={`${index}-${segment}`} className="inline-flex min-w-0 items-center gap-0.5">
                  <span className="text-muted-foreground/50">/</span>
                  <button
                    type="button"
                    disabled={busy}
                    aria-current={index === segments.length - 1 ? 'location' : undefined}
                    onClick={() => openFolder(segments.slice(0, index + 1).join('/'))}
                    className="max-w-[9rem] truncate rounded px-1.5 py-0.5 font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
                  >
                    {segment}
                  </button>
                </span>
              ))}
              {cwd !== '' && <Button aria-label="Go up" variant="ghost" size="icon" title="Go up" disabled={busy} onClick={() => openFolder(parentPath(cwd))} className="ml-auto h-7 w-7"><ArrowUp /></Button>}
            </div>
            <div className="relative border-b p-2">
              <Search aria-hidden="true" className="pointer-events-none absolute left-4 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" aria-label="Filter this folder" placeholder="Filter this folder" className="h-8 pl-8" value={filter} onChange={(event) => setFilter(event.target.value)} />
            </div>

            {selected.length > 0 && (
              <div role="group" aria-label="Selected items" className="flex items-center gap-1 border-b bg-accent/40 px-3 py-1 text-xs">
                <span className="mr-auto font-medium">{selected.length} selected</span>
                {selectionActions.map((action) => action && (
                  <Button key={action.label} variant="ghost" size="icon" className={`h-8 w-8 ${action.destructive ? 'text-destructive hover:text-destructive' : ''}`} aria-label={action.label} title={action.label} disabled={action.disabled} onClick={action.onSelect}><action.icon /></Button>
                ))}
              </div>
            )}

            {entries.length > 0 && (
              <div className="flex items-center gap-2 border-b bg-muted/20 px-3 py-1.5 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  aria-label={`Select all (${visible.length})`}
                  disabled={busy || visible.length === 0}
                  ref={(input) => { if (input) input.indeterminate = selected.length > 0 && selected.length < visible.length; }}
                  checked={selected.length > 0 && selected.length === visible.length}
                  onChange={toggleSelectAll}
                  className="shrink-0 cursor-pointer"
                />
                {sortHeader('name', 'Name', 'mr-auto')}
                {sortHeader('size', 'Size')}
                {sortHeader('modified', 'Modified', `w-36 ${hasEditor ? 'hidden' : 'hidden @xl:inline-flex'}`)}
                <span className="w-8" />
              </div>
            )}

            <ContextMenu>
              <ContextMenuTrigger asChild>
                <div tabIndex={0} aria-label="File browser" className="max-h-[65vh] min-h-40 flex-1 overflow-y-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @3xl:max-h-none">
                  {loading && <p role="status" className="flex items-center justify-center gap-2 px-4 py-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Loading folder…</p>}
                  {!loading && !listing?.failed && entries.length === 0 && (
                    <div className="empty-state"><Folder /><h3 className="section-heading">Empty folder</h3>{canWrite && <p>Upload a file or create a folder using the controls above.</p>}</div>
                  )}
                  {entries.length > 0 && visible.length === 0 && <p className="px-4 py-8 text-center text-sm text-muted-foreground">Nothing in this folder matches “{filter}”.</p>}
                  {visible.map((entry) => {
                    const isSelected = selectedNames.has(entry.name);
                    const multiple = isSelected && selected.length > 1;
                    const isOpen = active?.path === joinPath(cwd, entry.name);
                    return (
                      <ContextMenu key={entry.name} onOpenChange={(open) => { if (open) selectContextEntry(entry.name); }}>
                        <ContextMenuTrigger asChild>
                          <div
                            tabIndex={0}
                            aria-label={entry.name}
                            onClick={(event) => {
                              if ((event.target as HTMLElement).closest('button, input')) return;
                              selectEntry(entry.name, event);
                            }}
                            className={`flex select-none items-center gap-2 border-b px-3 py-1 text-sm transition-colors ${isSelected || isOpen ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/40'} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring`}
                          >
                            <input
                              type="checkbox"
                              aria-label={`Select ${entry.name}`}
                              checked={isSelected}
                              disabled={busy}
                              onChange={(event) => selectEntry(entry.name, { shiftKey: (event.nativeEvent as MouseEvent).shiftKey === true, ctrlKey: true, metaKey: false })}
                              onClick={(event) => event.stopPropagation()}
                              className="shrink-0 cursor-pointer"
                            />
                            <button
                              type="button"
                              disabled={busy}
                              className="flex min-h-8 min-w-0 flex-1 items-center gap-2 text-left"
                              onClick={(event) => {
                                event.stopPropagation();
                                selectEntry(entry.name, event);
                                if (!event.ctrlKey && !event.metaKey && !event.shiftKey) openEntry(entry);
                              }}
                            >
                              <EntryIcon entry={entry} />
                              <span className="truncate font-medium" title={entry.name}>{entry.name}</span>
                            </button>
                            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{entry.is_directory ? '' : formatBytes(entry.size_bytes)}</span>
                            <span className={`w-36 shrink-0 text-xs tabular-nums text-muted-foreground ${hasEditor ? 'hidden' : 'hidden @xl:inline'}`}>{new Date(entry.modified_at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={`More actions for ${entry.name}`} disabled={busy}><MoreHorizontal /></Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end" className="[&_svg]:size-4"><MenuActions actions={entryActions(entry)} Item={DropdownMenuItem} Separator={DropdownMenuSeparator} /></DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </ContextMenuTrigger>
                        <ContextMenuContent aria-label={multiple ? `Actions for ${selected.length} selected items` : `Actions for ${entry.name}`}>
                          <ContextMenuLabel>{multiple ? `${selected.length} items selected` : entry.name}</ContextMenuLabel>
                          <MenuActions actions={multiple ? selectionActions : entryActions(entry)} Item={ContextMenuItem} Separator={ContextMenuSeparator} />
                        </ContextMenuContent>
                      </ContextMenu>
                    );
                  })}
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent aria-label="Folder actions">
                <ContextMenuLabel>{cwd || 'server root'}</ContextMenuLabel>
                <MenuActions
                  actions={[
                    ...createActions,
                    { label: 'Upload files', icon: Upload, onSelect: () => fileInputRef.current?.click(), disabled: !canWrite || busy },
                    ...(selected.length > 0 ? [null, ...selectionActions] : []),
                    null,
                    { label: 'Refresh', icon: RefreshCw, onSelect: () => void load(), disabled: busy },
                  ]}
                  Item={ContextMenuItem}
                  Separator={ContextMenuSeparator}
                />
              </ContextMenuContent>
            </ContextMenu>
            {hasEditor && <Button variant="outline" size="sm" className="m-2 @3xl:hidden" onClick={() => { if (!active) files.activate(buffers[0].id); setShowEditor(true); }}>Back to editor</Button>}
          </section>

          {/* Editor */}
          {hasEditor && (
            <section aria-label="File editor" className={`min-h-0 min-w-0 flex-col @3xl:flex ${showEditor ? 'flex h-[75dvh] @3xl:h-auto' : 'hidden'}`}>
              <div className="flex items-stretch border-b bg-muted/30">
                <Button variant="ghost" size="sm" className="shrink-0 rounded-none @3xl:hidden" onClick={() => setShowEditor(false)}><ArrowLeft />Browse</Button>
                <div role="tablist" aria-label="Open files" className="flex min-w-0 flex-1 overflow-x-auto">
                  {buffers.map((buffer, index) => {
                    const isActive = buffer.id === active?.id;
                    const show = (id: number) => { files.activate(id); setFinding(false); };
                    return (
                      <div key={buffer.id} role="presentation" className={`flex shrink-0 items-center border-r ${isActive ? 'bg-card shadow-[inset_0_2px_var(--primary)]' : 'text-muted-foreground'}`}>
                        <button
                          type="button"
                          role="tab"
                          id={`file-tab-${buffer.id}`}
                          aria-selected={isActive}
                          aria-controls={`file-panel-${buffer.id}`}
                          tabIndex={isActive || (!active && index === 0) ? 0 : -1}
                          title={buffer.path}
                          onClick={() => show(buffer.id)}
                          onKeyDown={(event) => {
                            const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                            if (!step) return;
                            event.preventDefault();
                            const next = buffers[(index + step + buffers.length) % buffers.length];
                            show(next.id);
                            document.getElementById(`file-tab-${next.id}`)?.focus();
                          }}
                          className="flex h-9 max-w-48 items-center gap-1.5 pl-3 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          {isDirty(buffer) && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"><span className="sr-only">Unsaved: </span></span>}
                          <span className="truncate">{baseName(buffer.path)}</span>
                        </button>
                        <button type="button" aria-label={`Close ${baseName(buffer.path)}`} disabled={buffer.saving} onClick={() => void closeFile(buffer)} className="mx-1 grid h-6 w-6 place-items-center rounded hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
              {!active && <p className="grid flex-1 place-items-center p-6 text-sm text-muted-foreground">Choose an open file above, or pick one from the list.</p>}
              {active && (
                <div className="flex items-center gap-1 border-b px-3 py-1">
                  <span className="mr-auto min-w-0 truncate font-mono text-xs text-muted-foreground" title={active.path}>{active.path}</span>
                  <Button variant="ghost" size="sm" className="h-7 px-2" disabled={active.revision === null} onClick={() => setFinding(true)}><Search />Find</Button>
                  <Button variant="ghost" size="sm" className="h-7 px-2" disabled={active.revision === null || active.isNew} onClick={() => setHistoryId(active.id)}><History />History</Button>
                </div>
              )}
              {active?.error && !active.conflict && reviewId !== active.id && <p role="alert" className="border-b px-3 py-2 text-sm text-destructive">{active.error}</p>}
              {buffers.map((buffer) => (
                <div key={buffer.id} id={`file-panel-${buffer.id}`} role="tabpanel" aria-labelledby={`file-tab-${buffer.id}`} hidden={buffer.id !== active?.id} className={buffer.id === active?.id ? 'flex min-h-0 flex-1 flex-col' : undefined}>
                  <CodeEditor
                    id={buffer.id}
                    path={buffer.path}
                    value={buffer.text}
                    saved={buffer.saved}
                    readOnly={!canWrite || buffer.saving}
                    disabled={buffer.revision === null}
                    finding={finding && buffer.id === active?.id}
                    onFindingChange={setFinding}
                    onChange={files.change}
                  />
                </div>
              ))}
              {active && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2">
                  <p className="text-xs text-muted-foreground">
                    <span className={activeDirty ? 'font-medium text-amber-700 dark:text-amber-400' : undefined}>
                      {active.saving ? 'Saving…' : active.loading ? 'Loading…' : active.revision === null ? 'Not loaded' : activeDirty ? 'Unsaved changes' : canWrite ? 'Saved' : 'Read-only'}
                    </span>
                    {active.revision !== null && <> · {extensionOf(active.path).toUpperCase() || 'Text'} · {describeFormat(active.format)}</>}
                  </p>
                  {canWrite && <Button size="sm" title="Ctrl+S or ⌘S" disabled={busy || !activeDirty} onClick={review}>Review changes</Button>}
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </>
  );
}
