import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, FileConflictError } from '../../api/client';
import type { FileContent } from '../../api/types';
import { isWithin } from '../../lib/files';
import { restoreFormat, toEditorText } from '../../lib/text-format';

/** An open file and the edits that have not been saved yet. */
export interface FileBuffer {
  id: number;
  path: string;
  /** The exact content last read from or saved to the server. */
  base: string;
  /** base as the editor shows it. */
  saved: string;
  text: string;
  /** Saves keep the encoding and line endings of this content. */
  format: string;
  /** Null until the file has loaded, so a failed load can never be saved. */
  revision: string | null;
  isNew: boolean;
  loading: boolean;
  saving: boolean;
  error: string | null;
  conflict: FileContent | null;
}

const blank = (id: number, path: string): FileBuffer => ({
  id, path, base: '', saved: '', text: '', format: '', revision: null, isNew: false, loading: true, saving: false, error: null, conflict: null,
});

const loaded = (content: string, revision: string): Partial<FileBuffer> => {
  const text = toEditorText(content);
  return { base: content, saved: text, text, format: content, revision, isNew: false, loading: false, error: null, conflict: null };
};

export const isDirty = (buffer: FileBuffer) =>
  buffer.revision !== null && (buffer.isNew || buffer.text !== buffer.saved || buffer.format !== buffer.base);

/** The exact content a save would write. */
export const draftContent = (buffer: FileBuffer) => restoreFormat(buffer.format, buffer.text);

export function useFileBuffers(serverId: string, initialPath: string | null) {
  const [buffers, setBuffers] = useState<FileBuffer[]>(() => (initialPath ? [blank(0, initialPath)] : []));
  const [activeId, setActiveId] = useState<number | null>(initialPath ? 0 : null);
  // Responses must apply to the latest buffers, not those of an old render.
  const latest = useRef(buffers);
  const nextId = useRef(1);

  const commit = useCallback((next: FileBuffer[]) => { latest.current = next; setBuffers(next); }, []);
  const find = (id: number) => latest.current.find((buffer) => buffer.id === id);
  const patch = useCallback((id: number, changes: Partial<FileBuffer>) => {
    commit(latest.current.map((buffer) => (buffer.id === id ? { ...buffer, ...changes } : buffer)));
  }, [commit]);

  const read = useCallback(async (id: number, path: string) => {
    patch(id, { loading: true, error: null });
    try {
      const file = await api.readFileContent(serverId, path);
      const buffer = find(id);
      // Never replace what was typed while the file was being read again.
      if (buffer?.path === path) patch(id, isDirty(buffer) || buffer.saving ? { loading: false } : loaded(file.content, file.revision));
    } catch (err) {
      const buffer = find(id);
      if (buffer?.path === path) {
        const error = err instanceof ApiError ? err.detail : 'Failed to load file';
        patch(id, { loading: false, error, ...(isDirty(buffer) ? {} : { revision: null }) });
      }
    }
  }, [serverId, patch]);

  useEffect(() => {
    if (initialPath) void read(0, initialPath);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** Shows a file. Unsaved edits stay; otherwise the newest content is read. */
  async function open(path: string) {
    const existing = latest.current.find((buffer) => buffer.path === path);
    const id = existing?.id ?? nextId.current++;
    if (!existing) commit([...latest.current, blank(id, path)]);
    setActiveId(id);
    if (!existing || (!isDirty(existing) && !existing.loading && !existing.saving)) await read(id, path);
    return find(id)?.revision != null ? id : null;
  }

  function create(path: string) {
    const existing = latest.current.find((buffer) => buffer.path === path);
    if (existing) {
      setActiveId(existing.id);
      return;
    }
    const id = nextId.current++;
    commit([...latest.current, { ...blank(id, path), revision: '', isNew: true, loading: false }]);
    setActiveId(id);
  }

  /** Saves a buffer and reports whether the server accepted it. */
  async function save(id: number, expectedRevision?: string): Promise<boolean> {
    const buffer = find(id);
    const revision = expectedRevision ?? buffer?.revision;
    if (!buffer || buffer.saving || revision === null || revision === undefined) return false;
    patch(id, { saving: true, error: null });
    const content = draftContent(buffer);
    try {
      const saved = await api.writeFileContent(serverId, buffer.path, content, revision);
      patch(id, { ...loaded(content, saved.revision), saving: false });
      return true;
    } catch (err) {
      if (err instanceof FileConflictError) {
        patch(id, { saving: false, conflict: err.current, error: buffer.conflict ? 'The file changed again. Review the updated comparison before saving.' : null });
      } else {
        patch(id, { saving: false, error: err instanceof ApiError ? err.detail : 'Failed to save file' });
      }
      return false;
    }
  }

  function close(ids: number[]) {
    const index = latest.current.findIndex((buffer) => buffer.id === activeId);
    const next = latest.current.filter((buffer) => !ids.includes(buffer.id));
    if (activeId !== null && ids.includes(activeId)) setActiveId((next[index] ?? next[next.length - 1])?.id ?? null);
    commit(next);
  }

  function refreshPaths(paths: string[]) {
    for (const buffer of latest.current) {
      if (paths.some((path) => isWithin(buffer.path, path)) && !isDirty(buffer) && !buffer.saving) {
        void read(buffer.id, buffer.path);
      }
    }
  }

  function movePath(from: string, to: string) {
    const destination = latest.current.filter((buffer) => isWithin(buffer.path, to) && !isWithin(buffer.path, from));
    const dirtyDestinations = new Set(destination.filter(isDirty).map((buffer) => buffer.path));
    const discarded = new Set(destination.filter((buffer) => !isDirty(buffer)).map((buffer) => buffer.id));
    const restartReads: FileBuffer[] = [];
    const next = latest.current.filter((buffer) => !discarded.has(buffer.id)).map((buffer) => {
      if (!isWithin(buffer.path, from)) return buffer;
      const path = to + buffer.path.slice(from.length);
      // A new, unsaved destination can exist only in the editor. Leave the
      // source draft at its old path if remapping would shadow that draft.
      if (dirtyDestinations.has(path)) return buffer;
      const moved = { ...buffer, path };
      if (buffer.loading) restartReads.push(moved);
      return moved;
    });
    if (activeId !== null && discarded.has(activeId)) {
      const path = find(activeId)?.path;
      setActiveId((next.find((buffer) => buffer.path === path) ?? next[0])?.id ?? null);
    }
    commit(next);
    for (const buffer of restartReads) void read(buffer.id, buffer.path);
  }

  return {
    buffers,
    active: buffers.find((buffer) => buffer.id === activeId) ?? null,
    activate: setActiveId,
    open,
    create,
    save,
    close,
    change: useCallback((id: number, text: string) => patch(id, { text }), [patch]),
    dismissConflict: (id: number) => patch(id, { conflict: null, error: null }),
    useServerVersion: (id: number, current: FileContent) => patch(id, loaded(current.content, current.revision)),
    /** Puts other content in the editor, to be reviewed and saved like an edit. */
    replaceDraft: (id: number, content: string) => patch(id, { text: toEditorText(content), format: content }),
    movePath,
    refreshPaths,
    within: (paths: string[]) => latest.current.filter((buffer) => paths.some((path) => isWithin(buffer.path, path))),
  };
}
