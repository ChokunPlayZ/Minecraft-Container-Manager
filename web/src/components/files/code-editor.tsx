import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { compareFileLines } from '../../lib/file-diff';
import { extensionOf } from '../../lib/files';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

// Must match .code-editor in index.css.
const LINE_HEIGHT = 20;
const CHARACTER_WIDTH = 7.25;
// Larger files are edited as plain text, so typing stays fast.
const MAX_DECORATED = 100_000;
const MAX_MATCHES = 5_000;
const CONFIG_TYPES = new Set(['yml', 'yaml', 'json', 'json5', 'hjson', 'properties', 'toml', 'ini', 'cfg', 'conf', 'env', 'lang', 'mcmeta']);
const SETTING = /^(\s*(?:- )?)("[^"]*"|[^\s"'#:=][^:=]*?)(\s*[:=])(.*)$/;

const CodeLine = memo(function CodeLine({ text, changed, config }: { text: string; changed: boolean; config: boolean }) {
  const setting = config && !/^\s*(#|;|\/\/|!)/.test(text) ? SETTING.exec(text) : null;
  return (
    <div className={changed ? 'bg-amber-500/15' : undefined}>
      {setting ? <>{setting[1]}<span className="font-medium text-primary">{setting[2]}</span>{setting[3]}<span className="text-sky-700 dark:text-sky-300">{setting[4]}</span></>
        : config && text.trim() && /^\s*(#|;|\/\/|!)/.test(text) ? <span className="italic text-muted-foreground">{text}</span>
        : text || '\n'}
    </div>
  );
});

/** A text field with line numbers, change markers and find. */
export const CodeEditor = memo(function CodeEditor({ id, path, value, saved, readOnly, disabled, finding, onFindingChange, onChange }: {
  id: number;
  path: string;
  value: string;
  /** The text on the server, used to mark changed lines. */
  saved: string;
  readOnly: boolean;
  disabled: boolean;
  finding: boolean;
  onFindingChange: (finding: boolean) => void;
  onChange: (id: number, value: string) => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLPreElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [match, setMatch] = useState(0);

  const lineCount = useMemo(() => value.split('\n').length, [value]);
  const numbers = useMemo(() => Array.from({ length: lineCount }, (_, index) => index + 1).join('\n'), [lineCount]);
  const decorated = value.length <= MAX_DECORATED;
  const settledValue = useDeferredValue(value);
  const changedLines = useMemo(() => new Set(
    settledValue.length <= MAX_DECORATED && settledValue !== saved
      ? compareFileLines(saved, settledValue).flatMap((row) => (row.changed && row.yours ? [row.yours.number] : []))
      : [],
  ), [saved, settledValue]);

  const matches = useMemo(() => {
    if (!finding || !query) return [];
    const found: number[] = [];
    for (const result of value.matchAll(new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'))) {
      if (found.push(result.index) === MAX_MATCHES) break;
    }
    return found;
  }, [finding, query, value]);
  const current = matches.length ? Math.min(match, matches.length - 1) : -1;
  const currentIndex = current < 0 ? -1 : matches[current];
  const matchLine = currentIndex < 0 ? -1 : value.slice(0, currentIndex).split('\n').length - 1;

  function syncScroll() {
    if (!input.current) return;
    if (gutter.current) gutter.current.scrollTop = input.current.scrollTop;
    if (layer.current) {
      layer.current.scrollTop = input.current.scrollTop;
      layer.current.scrollLeft = input.current.scrollLeft;
    }
  }

  // Follow the current match. Typing in the editor must not move the view.
  const latestValue = useRef(value);
  latestValue.current = value;
  useEffect(() => {
    const field = input.current;
    if (!field || currentIndex < 0) return;
    const line = latestValue.current.slice(0, currentIndex).split('\n');
    field.scrollTop = Math.max(0, (line.length - 1) * LINE_HEIGHT - field.clientHeight / 2);
    field.scrollLeft = Math.max(0, line[line.length - 1].length * CHARACTER_WIDTH - field.clientWidth / 2);
    syncScroll();
  }, [query, match, finding]); // eslint-disable-line react-hooks/exhaustive-deps

  function openFind() {
    const field = input.current;
    const selected = field ? value.slice(field.selectionStart, field.selectionEnd) : '';
    if (selected && !selected.includes('\n')) setQuery(selected);
    setMatch(0);
    onFindingChange(true);
    findInput.current?.select();
  }

  function closeFind() {
    onFindingChange(false);
    const field = input.current;
    field?.focus({ preventScroll: true });
    if (currentIndex >= 0) field?.setSelectionRange(currentIndex, currentIndex + query.length);
  }

  const step = (by: number) => { if (matches.length) setMatch((current + by + matches.length) % matches.length); };

  function onKeyDown(event: KeyboardEvent) {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      openFind();
    } else if (event.key === 'Escape' && finding) {
      event.preventDefault();
      closeFind();
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      {finding && (
        <div role="search" className="flex items-center gap-1 border-b px-2 py-1.5">
          <Input
            ref={findInput}
            autoFocus
            aria-label="Find in file"
            placeholder="Find in file"
            className="h-8 min-w-0 flex-1"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setMatch(0); }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              step(event.shiftKey ? -1 : 1);
            }}
          />
          <span role="status" className="shrink-0 px-1 text-xs tabular-nums text-muted-foreground">
            {query && (matches.length ? `${current + 1} of ${matches.length}${matches.length === MAX_MATCHES ? '+' : ''}` : 'No matches')}
          </span>
          <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Previous match" disabled={!matches.length} onClick={() => step(-1)}><ChevronUp /></Button>
          <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Next match" disabled={!matches.length} onClick={() => step(1)}><ChevronDown /></Button>
          <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Close find" onClick={closeFind}><X /></Button>
        </div>
      )}
      <div className="code-editor flex min-h-0 flex-1">
        <pre ref={gutter} aria-hidden="true" className="m-0 shrink-0 select-none overflow-hidden border-r bg-muted/40 pl-3 pr-2 text-right tabular-nums text-muted-foreground">{numbers}</pre>
        <div className="relative min-w-0 flex-1">
          <div ref={layer} aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden px-3">
            <div className="relative w-max min-w-full" style={{ minHeight: lineCount * LINE_HEIGHT }}>
              {matchLine >= 0 && <div className="absolute inset-x-0 bg-primary/20" style={{ top: matchLine * LINE_HEIGHT, height: LINE_HEIGHT }} />}
              {decorated && value.split('\n').map((line, index) => (
                <CodeLine key={index} text={line} changed={changedLines.has(index + 1)} config={CONFIG_TYPES.has(extensionOf(path))} />
              ))}
            </div>
          </div>
          <textarea
            ref={input}
            aria-label="File content"
            wrap="off"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            readOnly={readOnly}
            disabled={disabled}
            value={value}
            onChange={(event) => onChange(id, event.target.value)}
            onScroll={syncScroll}
            className={`absolute inset-0 h-full w-full resize-none overflow-auto border-0 bg-transparent px-3 caret-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${decorated ? 'text-transparent [-webkit-text-fill-color:transparent]' : ''}`}
          />
        </div>
      </div>
    </div>
  );
});
