import { describe, expect, it } from 'vitest';
import {
  decodeDesignerValue,
  getPropertiesMap,
  parseProperties,
  serializeProperties,
  updatePropertyInLines,
} from '../src/lib/server-properties';
import { decodeMotdFromProperties } from '../src/lib/motd';

const raw = [
  '#Minecraft server properties',
  'level-type=minecraft\\:normal',
  'motd=\\u00A7aHello\\nSecond\\=line\\!',
  'spaced = keep  ',
  'long=one\\',
  '    two',
  'path=C\\:\\\\dir\\#1',
  '',
].join('\r\n');

describe('server.properties escapes', () => {
  const map = () => getPropertiesMap(parseProperties(raw));

  it('decodes Java escapes and separators', () => {
    expect(map()).toEqual({
      'level-type': 'minecraft:normal',
      motd: '§aHello\nSecond=line!',
      spaced: 'keep  ',
      long: 'onetwo',
      path: 'C:\\dir#1',
    });
    expect(decodeMotdFromProperties(map().motd)).toEqual({ line1: '§aHello', line2: 'Second=line!' });
  });

  it('keeps untouched lines byte for byte', () => {
    expect(serializeProperties(parseProperties(raw))).toBe(raw);
    const out = serializeProperties(updatePropertyInLines(parseProperties(raw), 'spaced', 'new'));
    expect(out).toBe(raw.replace('spaced = keep  ', 'spaced = new'));
  });

  it('escapes edited values, including designer output', () => {
    const motd = decodeDesignerValue('§cRed\\n\\u00A7bBlue \\o/');
    const out = serializeProperties(updatePropertyInLines(parseProperties(raw), 'motd', motd));
    expect(out).toContain('motd=\\u00A7cRed\\n\\u00A7bBlue \\\\o/\r\n');
    expect(getPropertiesMap(parseProperties(out)).motd).toBe('§cRed\n§bBlue \\o/');
  });

  it('restores the original spelling when a value is changed back', () => {
    const changed = updatePropertyInLines(parseProperties(raw), 'level-type', 'minecraft:flat');
    const restored = updatePropertyInLines(changed, 'level-type', 'minecraft:normal');
    expect(serializeProperties(restored)).toBe(raw);
  });

  it('appends above the final line break', () => {
    const out = serializeProperties(updatePropertyInLines(parseProperties(raw), 'pvp', 'true'));
    expect(out).toBe(`${raw}pvp=true\r\n`);
  });
});

describe('space separated properties', () => {
  it.each(['=new', ':new'])('keeps the value %s when the key ends in an escaped separator', (value) => {
    for (const [line, key] of [['a\\= old', 'a='], ['a\\: old', 'a:'], ['a old', 'a']]) {
      const out = serializeProperties(updatePropertyInLines(parseProperties(line), key, value));
      expect(getPropertiesMap(parseProperties(out))).toEqual({ [key]: value });
    }
  });
});
