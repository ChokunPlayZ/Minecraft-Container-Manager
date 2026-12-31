import { useRef, type KeyboardEvent } from 'react';
import { ChevronRight, Folder, Loader2 } from 'lucide-react';
import type { FileEntry } from '../../api/types';
import { joinPath, parentPath } from '../../lib/files';

type Node = { path: string; name: string; level: number };

/** The server's folders. A folder's contents load when it is first expanded. */
export function FolderTree({ folders, expanded, current, disabled, onOpen, onToggle }: {
  folders: Record<string, FileEntry[]>;
  expanded: Set<string>;
  current: string;
  disabled: boolean;
  onOpen: (path: string) => void;
  onToggle: (path: string) => void;
}) {
  const tree = useRef<HTMLDivElement>(null);
  const nodes: Node[] = [];
  const collect = (dir: string, level: number) => {
    for (const entry of folders[dir] ?? []) {
      if (!entry.is_directory) continue;
      const path = joinPath(dir, entry.name);
      nodes.push({ path, name: entry.name, level });
      if (expanded.has(path)) collect(path, level + 1);
    }
  };
  collect('', 1);
  // Exactly one item is in the tab order; arrow keys reach the others.
  const tabStop = nodes.some((node) => node.path === current) ? current : nodes[0]?.path;

  function onKeyDown(event: KeyboardEvent, node: Node, index: number) {
    const focus = (path?: string) => {
      const items = [...(tree.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])];
      items.find((item) => item.dataset.path === path)?.focus();
    };
    const open = expanded.has(node.path);
    const actions: Record<string, () => void> = {
      ArrowDown: () => focus(nodes[index + 1]?.path),
      ArrowUp: () => focus(nodes[index - 1]?.path),
      Home: () => focus(nodes[0].path),
      End: () => focus(nodes[nodes.length - 1].path),
      ArrowRight: () => (open ? focus(nodes[index + 1]?.level > node.level ? nodes[index + 1].path : undefined) : onToggle(node.path)),
      ArrowLeft: () => (open ? onToggle(node.path) : focus(parentPath(node.path))),
    };
    if (!actions[event.key]) return;
    event.preventDefault();
    actions[event.key]();
  }

  return (
    <div ref={tree} role="tree" aria-label="Folders" className="space-y-0.5">
      {nodes.map((node, index) => (
        <button
          key={node.path}
          type="button"
          role="treeitem"
          data-path={node.path}
          aria-level={node.level}
          aria-expanded={expanded.has(node.path)}
          aria-selected={node.path === current}
          tabIndex={node.path === tabStop ? 0 : -1}
          disabled={disabled}
          title={node.name}
          onClick={(event) => {
            if ((event.target as Element).closest('[data-toggle]')) onToggle(node.path);
            else onOpen(node.path);
          }}
          onKeyDown={(event) => onKeyDown(event, node, index)}
          style={{ paddingLeft: `${(node.level - 1) * 12 + 2}px` }}
          className={`flex h-8 w-full items-center gap-1 rounded-md pr-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${node.path === current ? 'bg-accent font-medium text-accent-foreground' : 'hover:bg-accent/50'}`}
        >
          <span data-toggle className="grid h-7 w-5 shrink-0 place-items-center text-muted-foreground">
            {expanded.has(node.path) && !folders[node.path] ? <Loader2 className="h-3 w-3 animate-spin" /> : <ChevronRight className={`h-3.5 w-3.5 transition-transform ${expanded.has(node.path) ? 'rotate-90' : ''}`} />}
          </span>
          <Folder className="h-4 w-4 shrink-0 text-amber-600" />
          <span className="truncate">{node.name}</span>
        </button>
      ))}
    </div>
  );
}
