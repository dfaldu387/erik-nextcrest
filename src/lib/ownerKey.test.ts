import { describe, expect, it } from 'vitest';
import type { LandRecord } from '@/data/types';
import { batchOwnerKeys, reviewBatch } from './importReview';
import type { BatchFile, OwnerMatches } from './importReview';
import { ownerKey } from './ownerKey';
import type { Mapping } from './importMapping';

describe('ownerKey', () => {
  it('builds the same key the database builds from name, address, state and ZIP', () => {
    expect(ownerKey({ name: 'Smith, John', address: 'PO Box 112', state: ' ga ', zip: '30301-1234' })).toBe(
      'SMITH JOHN|PO BOX 112|GA|30301',
    );
  });

  it('returns null when the owner name or mailing address is blank', () => {
    expect(ownerKey({ name: '  ', address: 'PO Box 1', state: 'GA', zip: '30301' })).toBeNull();
    expect(ownerKey({ name: 'Smith John', address: '', state: 'GA', zip: '30301' })).toBeNull();
  });
});

// Columns: APN, State, County, Owner, Mail Full Address, Mail State, Mail Zip
const mapping: Mapping = { fips: -1, apn: 0, state: 1, county: 2, ownerName: 3, acres: -1, zip: -1, phone: -1 };
const header = ['APN', 'State', 'County', 'Owner', 'Mail Full Address', 'Mail State', 'Mail Zip'];
const file: BatchFile = {
  name: 'new.csv',
  mapping,
  table: [
    header,
    ['11-22-33', 'GA', 'Hardee', 'Smith John', 'PO Box 112', 'GA', '30301'],
    ['44-55-66', 'GA', 'Hardee', 'Smith John', 'PO Box 112', 'GA', '30301'],
    ['77-88-99', 'GA', 'Hardee', 'Nobody Here', 'Elsewhere Rd', 'GA', '30301'],
  ],
};
const noneOwned = new Map<string, LandRecord>();

describe('owner and address matching on import', () => {
  it('lists the owner keys of the batch', () => {
    expect(batchOwnerKeys([file]).sort()).toEqual(['NOBODY HERE|ELSEWHERE RD|GA|30301', 'SMITH JOHN|PO BOX 112|GA|30301'].sort());
  });

  it('saves a new parcel whose owner already has a DIFFERENT parcel, noting the other parcel', () => {
    // An owner with several parcels is normal; a different APN is a different parcel and must be saved.
    const stored: OwnerMatches = new Map([['SMITH JOHN|PO BOX 112|GA|30301', { apn: '99-00-11', state: 'GA', county: 'Rusk' }]]);
    const rows = reviewBatch([file], noneOwned, stored);
    expect(rows[0].status).toBe('new');
    expect(rows[0].reason).toContain('99-00-11');
    expect(rows[0].sameOwnerParcel).toEqual({ apn: '99-00-11', state: 'GA', county: 'Rusk' });
    expect(rows[1].status).toBe('new');
    expect(rows[2].status).toBe('new');
    expect(rows[2].sameOwnerParcel).toBeUndefined();
  });

  it('keeps a parcel that is already stored as owned; the owner’s other parcels stay new', () => {
    const stored: OwnerMatches = new Map([['SMITH JOHN|PO BOX 112|GA|30301', { apn: '11-22-33', state: 'GA', county: 'Hardee' }]]);
    const rows = reviewBatch([file], noneOwned, stored);
    expect(rows[0].status).toBe('owned');
    expect(rows[1].status).toBe('new');
  });

  it('never sets a parcel aside for review because of its owner (those rows were never saved)', () => {
    const stored: OwnerMatches = new Map([['SMITH JOHN|PO BOX 112|GA|30301', { apn: '99-00-11', state: 'GA', county: 'Rusk' }]]);
    expect(reviewBatch([file], noneOwned, stored).some((r) => r.status === 'review')).toBe(false);
  });

  it('leaves rows with no owner match as new', () => {
    const rows = reviewBatch([file], noneOwned, new Map());
    expect(rows.map((r) => r.status)).toEqual(['new', 'new', 'new']);
  });
});
