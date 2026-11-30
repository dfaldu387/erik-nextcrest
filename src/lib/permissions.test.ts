import { describe, expect, it } from 'vitest';
import { areaForPath, isNavVisible } from './permissions';
import { navigation } from '@/constants/navigation';

// A role's access, as the sidebar sees it: an area is open unless the role has None for it.
const only = (areas: string[]) => (area: string) => areas.includes(area);

describe('areaForPath', () => {
  it('maps pages to their permission area', () => {
    expect(areaForPath('/team')).toBe('Team and settings');
    expect(areaForPath('/import-export')).toBe('Data Purchases and Import');
    expect(areaForPath('/properties/123')).toBe('Properties');
  });

  it('returns null for pages open to everyone signed in', () => {
    expect(areaForPath('/sign-in')).toBeNull();
    expect(areaForPath('/unknown-page')).toBeNull();
  });
});

describe('isNavVisible', () => {
  it('shows a menu item when its area is open', () => {
    expect(isNavVisible('/reports', only(['Reports']))).toBe(true);
  });

  it('hides a menu item when its area is not open', () => {
    expect(isNavVisible('/team', only(['Dashboard']))).toBe(false);
  });

  it('always shows items without an area', () => {
    expect(isNavVisible('/unknown-page', only([]))).toBe(true);
  });

  it('gives every menu item an area, so none is shown by accident', () => {
    const unmapped = navigation.filter((item) => areaForPath(item.to) === null).map((item) => item.to);
    expect(unmapped).toEqual([]);
  });
});
