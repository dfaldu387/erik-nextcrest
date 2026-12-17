import { describe, expect, it } from 'vitest';
import type { LandRecord } from '@/data/types';
import { TEXTER_HEADERS, texterPhones, texterRow } from './texterFile';

const base = {
  id: 'p1', apn: '13-11-05', state: 'AL', county: 'Cherokee', zip: '35959', acres: 0.25, ownerName: 'SMITH RICHARD',
  ownerType: 'Individual', phone: '2564580125', status: 'never_marketed', timesContacted: 0, responded: false,
  lastContactedAt: null, acquiredAt: '2026-01-01', assignedTo: null,
  phoneList: [{ number: '2564580125', lineType: 'Mobile' }, { number: '7063978170', lineType: 'Mobile' }],
} as unknown as LandRecord;

describe('TEXTER_HEADERS', () => {
  it('matches the Cherokee sample order and ends with Selling Zip', () => {
    expect(TEXTER_HEADERS.slice(0, 3)).toEqual(['First Name', 'Last Name', 'Phone']);
    expect(TEXTER_HEADERS.slice(18, 23)).toEqual(['Phone 2', 'Phone 3', 'Phone 4', 'Phone 5', 'Phone 6']);
    expect(TEXTER_HEADERS[TEXTER_HEADERS.length - 1]).toBe('Selling Zip');
    expect(TEXTER_HEADERS).toHaveLength(24);
  });
});

describe('texterPhones', () => {
  it('lists up to six usable numbers, skipping suppressed and landline numbers', () => {
    const r = { ...base, phoneList: [
      { number: '2564580125', lineType: 'Mobile' }, { number: '9999999999', lineType: 'Mobile' },
      { number: '2565550000', lineType: 'Landline' }, { number: '7063978170', lineType: 'Mobile' },
    ] } as unknown as LandRecord;
    expect(texterPhones(r, new Set(['9999999999']))).toEqual(['2564580125', '7063978170']);
  });

  it('gives a verified owner the primary number only', () => {
    const r = { ...base, ownerVerification: 'verified' } as unknown as LandRecord;
    expect(texterPhones(r, new Set())).toEqual(['2564580125']);
  });
});

describe('texterRow', () => {
  it('puts the full owner name in First Name when the owner has no first name', () => {
    const r = { ...base, ownerName: 'JUBILEIGH LLC' } as unknown as LandRecord;
    const row = texterRow(r, undefined, ['2564580125'], 'NO');
    expect(row[0]).toBe('Jubileigh LLC');
    expect(row[10]).toBe('JUBILEIGH LLC');
  });

  it('uses the stored First Name and Last Name as they are, with the middle name left out', () => {
    const r = { ...base, ownerName: 'Hamilton Stewart Barbara' } as unknown as LandRecord;
    const row = texterRow(r, { 'Owner Full Name': 'Hamilton Stewart Barbara', 'Owner 1 First Name': 'Stewart', 'Owner 1 Middle Name': 'Barbara', 'Owner 1 Last Name': 'Hamilton' }, ['2564580125'], 'NO');
    expect(row[0]).toBe('Stewart');
    expect(row[1]).toBe('Hamilton');
  });

  it('uses the Land Portal first-name column as given, even when it is not in the full name', () => {
    const r = { ...base, ownerName: 'Smith Willie James' } as unknown as LandRecord;
    const row = texterRow(r, { 'Owner Full Name': 'Smith Willie James', 'Owner 1 First Name': 'Bob', 'Owner 1 Last Name': 'Smith' }, ['2564580125'], 'NO');
    expect(row[0]).toBe('Bob');
    expect(row[1]).toBe('Smith');
  });

  it('keeps a multi-word Land Portal first name exactly as given', () => {
    const r = { ...base, ownerName: 'Ford Bradford Sallie Willis' } as unknown as LandRecord;
    const row = texterRow(r, { 'Owner Full Name': 'Ford Bradford Sallie Willis', 'Owner 1 First Name': 'Bradford Sallie Wil', 'Owner 1 Last Name': 'Ford' }, ['2564580125'], 'NO');
    expect(row[0]).toBe('Bradford Sallie Wil');
    expect(row[1]).toBe('Ford');
  });

  it('copies the stored first name exactly, initials included (Macon 23020900000140000 stays as Land Portal has it until the record is fixed)', () => {
    const r = { ...base, ownerName: 'Boles H Hampton H, Boles Margaret' } as unknown as LandRecord;
    const row = texterRow(r, { 'Owner 1 First Name': 'H Hampton', 'Owner 1 Middle Name': 'H', 'Owner 1 Last Name': 'Boles' }, ['2564580125'], 'NO');
    expect(row[0]).toBe('H Hampton');
    expect(row[1]).toBe('Boles');
  });

  it('keeps a plain first name with a middle initial as the first name only', () => {
    const r = { ...base, ownerName: 'Smith Richard A' } as unknown as LandRecord;
    const row = texterRow(r, { 'Owner 1 First Name': 'Richard', 'Owner 1 Middle Name': 'A', 'Owner 1 Last Name': 'Smith' }, ['2564580125'], 'NO');
    expect(row[0]).toBe('Richard');
  });

  it('fills the Land Portal fields and the Selling Zip last', () => {
    const fields = { 'Parcel Full Address': 'COUNTY ROAD 51', 'Lot Acres': 0.25, 'Parcel City': 'CEDAR BLUFF', Latitude: '34.1', Zoning: 'R1', 'FEMA Flood Coverage': '0' };
    const row = texterRow(base, { ...fields, 'Owner 1 First Name': 'Richard', 'Owner 1 Last Name': 'Smith' }, ['2564580125', '7063978170'], 'YES');
    expect(row).toHaveLength(TEXTER_HEADERS.length);
    expect(row[0]).toBe('Richard');
    expect(row[1]).toBe('Smith');
    expect(row[3]).toBe('COUNTY ROAD 51');
    expect(row[6]).toBe('CEDAR BLUFF');
    expect(row[11]).toBe('34.1');
    expect(row[14]).toBe('0');
    expect(row[18]).toBe('7063978170');
    expect(row[row.length - 1]).toBe('YES');
  });
});
