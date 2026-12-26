import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Mod, ModProvider } from '../api/types';

interface InstalledFrom {
  provider: ModProvider;
  projectId?: string;
  projectSlug?: string;
}

/**
 * The panel's installed list, plus jars this screen has installed that the list does not
 * show yet. Every new list from the panel is authoritative and replaces those additions,
 * so a jar deleted anywhere stops counting as installed.
 */
export function useInstalledMods(reported: Mod[]) {
  const [added, setAdded] = useState<Mod[]>([]);

  useEffect(() => setAdded((current) => (current.length ? [] : current)), [reported]);

  const installedMods = useMemo(() => (added.length ? [...reported, ...added] : reported), [reported, added]);

  const recordInstalled = useCallback((mod: Mod, from: InstalledFrom) => {
    setAdded((current) => [
      ...current.filter((other) => other.file !== mod.file),
      { provider: from.provider, project_id: from.projectId, project_slug: from.projectSlug, ...mod },
    ]);
  }, []);

  const forgetInstalled = useCallback((file: string) => {
    setAdded((current) => current.filter((mod) => mod.file !== file));
  }, []);

  return { installedMods, recordInstalled, forgetInstalled };
}
