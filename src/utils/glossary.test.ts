import test from 'node:test';
import assert from 'node:assert/strict';
import type { GlossaryEntry } from '../types';
import {
  buildGlossaryPromptBlock,
  getActiveGlossaryEntries,
  MAX_GLOSSARY_ENTRIES,
  parseGlossaryHeaderValue,
  sanitizeGlossaryEntries,
  serializeGlossaryHeaderValue,
} from './glossary';

test('sanitizeGlossaryEntries deduplicates case-insensitively, strips control newlines, and enforces 50-entry ceiling', () => {
  const noisy = Array.from({ length: 65 }, (_, idx) => ({
    id: `g_${idx}`,
    source: `  Brand\n#${idx}  `,
    target: `ប្រេន\t#${idx}`,
    enabled: idx % 2 === 0,
  }));

  noisy.unshift({
    id: 'dup_0',
    source: 'brand #0',
    target: 'ប្រេនដំបូង',
    enabled: true,
  });

  const clean = sanitizeGlossaryEntries([
    null,
    { source: '', target: 'x' },
    { source: 'x', target: '   ' },
    ...noisy,
  ]);

  assert.equal(clean.length, MAX_GLOSSARY_ENTRIES);
  assert.equal(clean[0].source, 'brand #0');
  assert.equal(clean[0].target, 'ប្រេនដំបូង');
  assert.equal(clean[1].source, 'Brand #1');
  assert.equal(clean[1].target, 'ប្រេន #1');
  assert.equal(clean.some((item) => item.source.includes('\n')), false);
});

test('buildGlossaryPromptBlock includes only enabled entries and returns empty string when none active', () => {
  const entries: GlossaryEntry[] = [
    {
      id: '1',
      source: 'Shop Hoa Mai',
      target: 'ហាង ហួ ម៉ៃ',
      enabled: true,
      note: 'Tên thương hiệu',
    },
    {
      id: '2',
      source: '199k',
      target: '១៩៩ ពាន់',
      enabled: false,
    },
    {
      id: '3',
      source: 'Phnom Penh',
      target: 'ភ្នំពេញ',
      enabled: true,
    },
  ];

  assert.equal(getActiveGlossaryEntries(entries).length, 2);

  const block = buildGlossaryPromptBlock(entries);
  assert.ok(block.includes('CUSTOM GLOSSARY'));
  assert.ok(block.includes('"Shop Hoa Mai" => "ហាង ហួ ម៉ៃ" (Tên thương hiệu)'));
  assert.ok(block.includes('"Phnom Penh" => "ភ្នំពេញ"'));
  assert.equal(block.includes('199k'), false);

  assert.equal(
    buildGlossaryPromptBlock([{ id: 'x', source: 'A', target: 'B', enabled: false }]),
    ''
  );
  assert.equal(buildGlossaryPromptBlock([]), '');
});

test('serializeGlossaryHeaderValue & parseGlossaryHeaderValue round-trip Khmer Unicode cleanly', () => {
  const entries: GlossaryEntry[] = [
    { id: '1', source: 'Spa Minh Anh', target: 'ស្ប៉ា មិញ អាញ់', enabled: true },
    { id: '2', source: 'Disabled Brand', target: 'មិនប្រើ', enabled: false },
  ];

  const headerVal = serializeGlossaryHeaderValue(entries);
  assert.ok(headerVal.length > 0);
  // Header value must be pure ASCII
  assert.equal(/^[\x20-\x7E]+$/.test(headerVal), true);

  const parsed = parseGlossaryHeaderValue(headerVal);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].source, 'Spa Minh Anh');
  assert.equal(parsed[0].target, 'ស្ប៉ា មិញ អាញ់');
  assert.equal(parsed[0].enabled, true);

  assert.deepEqual(parseGlossaryHeaderValue('%%%malformed%%%'), []);
});
