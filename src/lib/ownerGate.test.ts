import { describe, expect, it } from 'vitest';
import { applyOwnerGate, parseOwnerCheckSummary } from './ownerGate';

const summary = parseOwnerCheckSummary({
  generated: '2026-12-17T00:00:00Z',
  checked: { 'AL|Macon': { land_portal_files: ['x.csv'], owned_parcels: 10 } },
  held: [{ state: 'AL', county: 'Macon', apn: '0203-0800-0000-30010', verdict: 'review' }],
});

describe('parseOwnerCheckSummary', () => {
  it('rejects a file that is not a summary', () => {
    expect(() => parseOwnerCheckSummary({ rows: [] })).toThrow(/not an owner check summary/);
  });
});

describe('applyOwnerGate', () => {
  it('holds a parcel whose APN matches a held entry, ignoring punctuation', () => {
    const rows = [
      { state: 'AL', county: 'Macon', apn: '02030800000030010' },
      { state: 'AL', county: 'Macon', apn: '0203-0800-0000-30010' },
      { state: 'AL', county: 'Macon', apn: '99999' },
    ];
    const r = applyOwnerGate(rows, summary);
    expect(r.held).toHaveLength(2);
    expect(r.kept.map((x) => x.apn)).toEqual(['99999']);
    expect(r.unchecked).toEqual([]);
  });

  it('reports a county with no owner check', () => {
    const r = applyOwnerGate([{ state: 'AL', county: 'Nowhere', apn: '1' }], summary);
    expect(r.unchecked).toEqual(['AL|Nowhere']);
  });
});
