import { describe, expect, it } from 'vitest';
import { describeFormat, restoreFormat, toEditorText } from '../src/lib/text-format';

describe('text format', () => {
  it.each([
    ['LF', 'a\nb\n'],
    ['CRLF', 'a\r\nb\r\n'],
    ['CR', 'a\rb'],
    ['mixed endings', 'a\r\nb\nc\r'],
    ['a byte order mark', '\uFEFFa\r\nb'],
    ['nothing', ''],
  ])('returns unchanged text with %s exactly', (_, original) => {
    expect(toEditorText(original)).not.toMatch(/\r|\uFEFF/);
    expect(restoreFormat(original, toEditorText(original))).toBe(original);
  });

  it('gives new lines the endings the file already uses', () => {
    expect(restoreFormat('\uFEFFa\r\nb\r\n', 'a\nnew\nb\n')).toBe('\uFEFFa\r\nnew\r\nb\r\n');
    expect(restoreFormat('single line', 'single line\nnext')).toBe('single line\nnext');
  });

  it('keeps each unchanged line ending in a mixed file', () => {
    expect(restoreFormat('a\r\nb\nc\r\nd', 'a\nb\nnew\nc\nd')).toBe('a\r\nb\nnew\r\nc\r\nd');
    expect(restoreFormat('a\r\nb\nc\r\nd', 'b\nc\nd')).toBe('b\nc\r\nd');
  });

  it('describes the format', () => {
    expect(describeFormat('a')).toBe('UTF-8 · LF');
    expect(describeFormat('\uFEFFa\r\n')).toBe('UTF-8 with BOM · CRLF');
    expect(describeFormat('a\r\nb\n')).toBe('UTF-8 · Mixed line endings');
  });
});
