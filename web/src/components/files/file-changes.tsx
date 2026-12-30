import { useMemo, useState } from 'react';
import { compareFileLines, type FileDiffRow } from '../../lib/file-diff';
import { toEditorText } from '../../lib/text-format';
import { Button } from '../ui/button';

const CONTEXT = 3;
const PAGE_SIZE = 400;

type ChangeLine = { kind: 'same' | 'removed' | 'added'; number: number; text: string } | { kind: 'gap'; count: number };

function changeLines(rows: FileDiffRow[]): ChangeLine[] {
  const lines: ChangeLine[] = [];
  let index = 0;
  while (index < rows.length) {
    let end = index;
    while (end < rows.length && rows[end].changed === rows[index].changed) end++;
    const run = rows.slice(index, end);
    if (rows[index].changed) {
      for (const { server } of run) if (server) lines.push({ kind: 'removed', ...server });
      for (const { yours } of run) if (yours) lines.push({ kind: 'added', ...yours });
    } else {
      const head = index === 0 ? 0 : CONTEXT;
      const tail = end === rows.length ? 0 : CONTEXT;
      const same = (row: FileDiffRow) => ({ kind: 'same' as const, ...row.yours! });
      if (run.length <= head + tail + 1) lines.push(...run.map(same));
      else lines.push(...run.slice(0, head).map(same), { kind: 'gap', count: run.length - head - tail }, ...run.slice(run.length - tail).map(same));
    }
    index = end;
  }
  return lines;
}

/** Shows the changed lines between two versions, with a few lines around them. */
export function FileChanges({ before, after }: { before: string; after: string }) {
  const lines = useMemo(() => changeLines(compareFileLines(toEditorText(before), toEditorText(after))), [before, after]);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const added = lines.filter((line) => line.kind === 'added').length;
  const removed = lines.filter((line) => line.kind === 'removed').length;

  if (added + removed === 0) {
    return <p className="p-4 text-sm text-muted-foreground">{before === after ? 'There are no differences.' : 'Only the line endings or encoding differ.'}</p>;
  }
  return (
    <div>
      <p className="px-4 py-2 text-xs text-muted-foreground">{added} {added === 1 ? 'line' : 'lines'} added, {removed} removed</p>
      <div role="region" aria-label="Changed lines" tabIndex={0} className="overflow-x-auto border-t font-mono text-xs leading-6">
        <div className="w-max min-w-full">
          {lines.slice(0, limit).map((line, index) => line.kind === 'gap' ? (
            <p key={index} className="bg-muted/50 px-4 font-sans text-muted-foreground">{line.count} unchanged lines</p>
          ) : (
            <div key={index} className={`flex ${line.kind === 'removed' ? 'bg-destructive/10' : line.kind === 'added' ? 'bg-emerald-500/15' : ''}`}>
              <span aria-hidden="true" className="w-12 shrink-0 select-none px-2 text-right tabular-nums text-muted-foreground">{line.number}</span>
              <span className="w-5 shrink-0 select-none text-center">
                {line.kind !== 'same' && <><span aria-hidden="true">{line.kind === 'removed' ? '−' : '+'}</span><span className="sr-only">{line.kind}: </span></>}
              </span>
              <pre className="m-0 px-2 font-mono">{line.text || ' '}</pre>
            </div>
          ))}
        </div>
      </div>
      {lines.length > limit && <div className="border-t p-3 text-center"><Button variant="outline" size="sm" onClick={() => setLimit(limit + PAGE_SIZE)}>Show more changes</Button></div>}
    </div>
  );
}
