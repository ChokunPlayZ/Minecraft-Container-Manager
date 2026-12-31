import { compareFileLines } from './file-diff';

const BOM = '\uFEFF';
const LINE = /\r\n|\r|\n/g;

/**
 * Browsers turn every line ending in a text field into \n. Editors therefore
 * show this normalized text, and restoreFormat puts the original format back.
 */
export function toEditorText(content: string): string {
  return (content.startsWith(BOM) ? content.slice(1) : content).replace(LINE, '\n');
}

function dominantEnding(endings: string[]): string {
  const count = (ending: string) => endings.filter((value) => value === ending).length;
  return ['\r\n', '\r'].reduce((best, ending) => (count(ending) > count(best) ? ending : best), '\n');
}

/** Encodes edited text like original, leaving every unchanged line as it was. */
export function restoreFormat(original: string, text: string): string {
  const before = toEditorText(original);
  if (before === text) return original;
  const bom = original.startsWith(BOM) ? BOM : '';
  const endings = original.match(LINE) ?? [];
  const usual = dominantEnding(endings);
  if (endings.every((ending) => ending === usual)) return bom + text.replaceAll('\n', usual);

  const kept = new Map<number, string>();
  for (const { server, yours } of compareFileLines(before, text)) {
    if (server && yours && endings[server.number - 1]) kept.set(yours.number, endings[server.number - 1]);
  }
  const lines = text.split('\n');
  return bom + lines.map((line, index) => (index === lines.length - 1 ? line : line + (kept.get(index + 1) ?? usual))).join('');
}

export function describeFormat(content: string): string {
  const endings = new Set(content.match(LINE) ?? ['\n']);
  const names: Record<string, string> = { '\n': 'LF', '\r\n': 'CRLF', '\r': 'CR' };
  return `UTF-8${content.startsWith(BOM) ? ' with BOM' : ''} · ${endings.size > 1 ? 'Mixed line endings' : names[[...endings][0]]}`;
}
