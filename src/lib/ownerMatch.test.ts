import { describe, expect, it } from 'vitest';
import { compareOwners, displayOwnerName, normalizeOwnerName, standardOwnerName, storedParties, wordsMatch } from './ownerMatch';

describe('normalizeOwnerName', () => {
  it('upper-cases, strips punctuation and filler words', () => {
    expect(normalizeOwnerName('Smith, John & Mary (Trust)')).toBe('SMITH JOHN MARY TRUST');
    expect(normalizeOwnerName('  Hatfield   Stewart ')).toBe('HATFIELD STEWART');
    expect(normalizeOwnerName('Smith John Jr. Etal')).toBe('SMITH JOHN');
  });
  it('handles empty input', () => {
    expect(normalizeOwnerName(null)).toBe('');
    expect(normalizeOwnerName('')).toBe('');
  });
});

describe('storedParties', () => {
  it('splits Nexcrest co-owner lists', () => {
    expect(storedParties('Thomas Natanza, Thomas Natanza Josiah')).toEqual(['Thomas Natanza', 'Thomas Natanza Josiah']);
    expect(storedParties('Single Owner')).toEqual(['Single Owner']);
    expect(storedParties(null)).toEqual([]);
  });
});

describe('wordsMatch', () => {
  it('allows one typo in a short word and a letter swap', () => {
    expect(wordsMatch('MAIME', 'MAMIE')).toBe(true);
    expect(wordsMatch('MCKINNEY', 'MCKINEY')).toBe(true);
    expect(wordsMatch('JOHN', 'JOAN')).toBe(false);
    expect(wordsMatch('MARY', 'MARK')).toBe(false);
  });
  it('matches an initial to a word starting with it', () => {
    expect(wordsMatch('D', 'DAVID')).toBe(true);
    expect(wordsMatch('D', 'JOHN')).toBe(false);
  });
});

describe('compareOwners', () => {
  it('same owner when the stored name is the Land Portal name in another order', () => {
    expect(compareOwners('HAMILTON STEWART BARBARA', 'Barbara Hamilton Stewart').verdict).toBe('same_owner');
    expect(compareOwners('HUNTER MILTON RANIER', 'Hunter Milton Ranier').verdict).toBe('same_owner');
  });
  it('same owner when a co-owner list contains the Land Portal owner', () => {
    expect(compareOwners('THOMAS NATANZA', 'Thomas Natanza, Thomas Natanza Josiah').verdict).toBe('same_owner');
    expect(compareOwners('JOHNSON WILLIAM E', 'Johnson William E, Johnson William E').verdict).toBe('same_owner');
  });
  it('same owner with a name variant on the first name', () => {
    const r = compareOwners('BYERS MAIME D', 'Byers Mamie Morgan');
    expect(r.verdict).toBe('same_owner');
    expect(r.matchedStoredOwner).toBe('Byers Mamie Morgan');
  });
  it('owner changed when no name is shared', () => {
    expect(compareOwners('MKNS 210 LLC', 'Archery Range Llc').verdict).toBe('owner_changed');
    expect(compareOwners('ALEXANDER MARY ESTHER', 'Shaw Anna').verdict).toBe('owner_changed');
    expect(compareOwners('LRC REAL ESTATE HOLDINGS LLC', 'Randall Property Holdings Llc').verdict).toBe('owner_changed');
  });
  it('review when only the surname is shared', () => {
    expect(compareOwners('STEWART JAMES', 'Hatfield Stewart, Hatfield Kathleen').verdict).toBe('review');
    expect(compareOwners('HOLLIS JERRY L', 'Hollis Deloise').verdict).toBe('review');
    expect(compareOwners('LIU GUOHAI', 'Zhang Liu, Zhang Jinjuan').verdict).toBe('review');
  });
  it('two bare initials do not count as the same person', () => {
    expect(compareOwners('U MUNDY V', 'U Mundy A').verdict).toBe('review');
  });
  it('two agreeing initials with the same surname are the same owner', () => {
    expect(compareOwners('ADKISON L H', 'H L Adkison').verdict).toBe('same_owner');
    expect(compareOwners('CLARK L L L', 'L L L Clark').verdict).toBe('same_owner');
  });
  it('scrambled letters of the same name are the same owner', () => {
    expect(compareOwners('E A S H A S', 'A S H A S E').verdict).toBe('same_owner');
  });
  it('a garbled multi-owner Land Portal name still matches the stored owner it contains', () => {
    expect(compareOwners('MOSS WILLOW D JESSE C SIMPSON SHIRLEY A JONES', 'Simpson James Edward Willow Dean Moss').verdict).toBe('same_owner');
  });
  it('surname found only later in the Land Portal name is reviewed, not called changed or same', () => {
    expect(compareOwners('WILLIAMS JAMES A JONES MARY', 'Mary Jones').verdict).toBe('review');
  });
  it('an LLC is not the same owner as a person who shares only an initial', () => {
    expect(compareOwners('TRIPLE S TREE FARM SERIES B LLC', 'Lori Beth Ingram').verdict).toBe('owner_changed');
    expect(compareOwners('SERIES F OF FREERENTCO LLC', 'Mitchell Bradford Freeman').verdict).toBe('owner_changed');
  });
  it('identical entity names are the same owner', () => {
    expect(compareOwners('NOT AVAILABLE FROM THE DATA SOURCE', 'Not Available From The Data Source').verdict).toBe('same_owner');
  });
  it('reports missing data', () => {
    expect(compareOwners('SMITH JOHN', null).verdict).toBe('no_stored_owner');
    expect(compareOwners('', 'Smith John').verdict).toBe('no_land_portal_owner');
  });
});

describe('displayOwnerName', () => {
  it('turns Land Portal LAST FIRST MIDDLE into FIRST MIDDLE LAST', () => {
    expect(displayOwnerName('Hamilton Stewart Barbara')).toBe('Stewart Barbara Hamilton');
    expect(displayOwnerName('Brown Robert P, Brown Carrie B')).toBe('Robert P Brown, Carrie B Brown');
    expect(displayOwnerName('Brunson Echol, Fluchia Brunson')).toBe('Echol Brunson, Fluchia Brunson');
  });
  it('uses the full name, so a cut-short split column does not shorten it', () => {
    expect(displayOwnerName('Potts Middleton Elva Lanice')).toBe('Middleton Elva Lanice Potts');
  });
  it('keeps entities and single names as they are', () => {
    expect(displayOwnerName('MKNS 210 LLC')).toBe('MKNS 210 LLC');
    expect(displayOwnerName('Hatfield')).toBe('Hatfield');
    expect(displayOwnerName('')).toBeNull();
  });
});

describe('standardOwnerName', () => {
  it('uses the Land Portal first, middle and last columns when they agree with the full name', () => {
    expect(standardOwnerName('Hamilton Stewart Barbara', 'Stewart', 'Barbara', 'Hamilton')).toBe('Stewart Barbara Hamilton');
  });
  it('falls back to the full name when a column is cut short', () => {
    expect(standardOwnerName('Potts Middleton Elva Lanice', 'Middleton', 'Elva Lanic', 'Potts')).toBe('Middleton Elva Lanice Potts');
  });
  it('falls back to the full name when there are no columns', () => {
    expect(standardOwnerName('Brown Robert P', null, null, null)).toBe('Robert P Brown');
  });
  it('keeps entities as they are', () => {
    expect(standardOwnerName('MKNS 210 LLC', null, null, null)).toBe('MKNS 210 LLC');
  });
});
