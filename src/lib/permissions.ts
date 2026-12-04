import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { getMyRole, listRolePermissions, type AccessLevel } from '@/services/teamAccess';

// Which permission area each page belongs to (the areas in the role matrix). Paths not listed are open to everyone signed in.
const AREA_BY_PATH: [string, string][] = [
  ['/dashboard', 'Dashboard'],
  ['/properties', 'Properties'],
  ['/purchases', 'Data Purchases and Import'],
  ['/check-before-buying', 'Data Purchases and Import'],
  ['/search-buy', 'Data Purchases and Import'],
  ['/skip-trace', 'Data Purchases and Import'],
  ['/import-export', 'Data Purchases and Import'],
  ['/data-refresh', 'Data Purchases and Import'],
  ['/duplicates', 'Duplicate Checker'],
  ['/lists', 'Lists and exports'],
  ['/campaigns', 'Campaigns'],
  ['/followups', 'Follow-ups and responders'],
  ['/responders', 'Follow-ups and responders'],
  ['/inbox', 'Follow-ups and responders'],
  ['/optouts', 'Opt-outs and wrong numbers'],
  ['/wrong-numbers', 'Opt-outs and wrong numbers'],
  ['/integrations', 'Integrations'],
  ['/reports', 'Reports'],
  ['/team', 'Team and settings'],
  ['/settings', 'Team and settings'],
];

/** The permission area a page belongs to, or null when the page is open to everyone signed in. */
export function areaForPath(pathname: string): string | null {
  const hit = AREA_BY_PATH.find(([path]) => pathname === path || pathname.startsWith(`${path}/`));
  return hit ? hit[1] : null;
}

// A stalled sign-in or database call must not leave the screen loading forever.
const ACCESS_LOAD_TIMEOUT_MS = 10_000;

function withTimeout<T>(work: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ACCESS_LOAD_TIMEOUT_MS);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** A menu item is shown when its page's area is open to the user. Items without an area are always shown. */
export function isNavVisible(path: string, canAccess: (area: string) => boolean): boolean {
  const area = areaForPath(path);
  return area === null || canAccess(area);
}

/**
 * What the signed-in user may open. Admins may open everything. Anyone else may open an area unless its access is None.
 * View is read-only: the page opens, but changes are hidden. Enforced in the app's pages; the database rules for rows are a separate change.
 */
export function usePermissions() {
  const role = useQuery({
    queryKey: ['my-role'],
    queryFn: () => withTimeout(getMyRole(), 'Your access took too long to load.'),
    staleTime: 5 * 60_000,
  });
  const perms = useQuery({
    queryKey: ['role-permissions'],
    queryFn: () => withTimeout(listRolePermissions(), 'Your access took too long to load.'),
    staleTime: 5 * 60_000,
  });

  const access = useMemo(() => {
    const map = new Map<string, AccessLevel>();
    for (const p of perms.data ?? []) map.set(`${p.role}|${p.area}`, p.access);
    return map;
  }, [perms.data]);

  const current = role.data ?? null;
  const isAdmin = current === 'admin';

  return {
    loading: role.isPending || perms.isPending,
    error: role.isError || perms.isError,
    // What went wrong, so the screen can say it instead of a generic message.
    errorMessage: (role.error ?? perms.error)?.message ?? null,
    reload: () => {
      void role.refetch();
      void perms.refetch();
    },
    role: current,
    isAdmin,
    canAccess: (area: string) => isAdmin || (access.get(`${current}|${area}`) ?? 'None') !== 'None',
    // Read-only areas (View) can be opened but not changed.
    canWrite: (area: string) => isAdmin || !['None', 'View'].includes(access.get(`${current}|${area}`) ?? 'None'),
    accessFor: (area: string): AccessLevel | null => (isAdmin ? 'Full' : (access.get(`${current}|${area}`) ?? null)),
  };
}
