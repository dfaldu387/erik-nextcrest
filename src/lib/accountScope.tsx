import { useQuery } from '@tanstack/react-query';
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { useAuth } from '@/lib/auth';
import { listScAccounts, type ScAccount } from '@/lib/scAccounts';
import { getMyScAccounts } from '@/services/nextcrestData';

// The SmarterContact account the screens show. null means all accounts.
// Remembered in this browser, so the choice survives a reload.
const STORAGE_KEY = 'nc-account-scope';

interface AccountScope {
  accountId: string | null;
  setAccountId: (id: string | null) => void;
  accounts: ScAccount[];
}

const AccountScopeContext = createContext<AccountScope>({ accountId: null, setAccountId: () => undefined, accounts: [] });

function readStored(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function AccountScopeProvider({ children }: { children: ReactNode }) {
  const [accountId, setAccountIdState] = useState<string | null>(() => readStored());

  // The accounts this user may see. With one account or none the switch is hidden.
  // The list waits for sign-in and is requested again for each signed-in user. A failed request is an error, not an empty
  // list, so it is not kept as the answer for five minutes (that hid the switch after sign-in).
  const auth = useAuth();
  const userId = auth.status === 'signed-in' ? auth.session.user.id : null;
  const accountsQuery = useQuery({
    queryKey: ['sc-accounts', userId],
    enabled: userId !== null,
    queryFn: async (): Promise<ScAccount[]> => {
      // Every user gets the names of the accounts they may see (migration 087), so Primary and Z can be told apart.
      const mine = await getMyScAccounts();
      if (mine !== null) return mine.map((a) => ({ id: a.id, label: a.label, profileId: null, enabled: true, accessExpiresAt: null }));
      // Older database without my_sc_accounts: only an admin can list the accounts.
      const result = await listScAccounts();
      if (!result.ok) throw new Error(result.message);
      return result.data.accounts.filter((a) => a.enabled);
    },
    staleTime: 5 * 60_000,
    retry: 1,
  });
  const accounts = useMemo<ScAccount[]>(() => accountsQuery.data ?? [], [accountsQuery.data]);

  const value = useMemo<AccountScope>(() => {
    const setAccountId = (id: string | null) => {
      setAccountIdState(id);
      try {
        if (id) window.localStorage.setItem(STORAGE_KEY, id);
        else window.localStorage.removeItem(STORAGE_KEY);
      } catch {
        // Storage can be blocked; the choice still applies for this visit.
      }
    };
    // A stored account that no longer exists falls back to all accounts.
    const known = accountId === null || accounts.some((a) => a.id === accountId);
    return { accountId: known ? accountId : null, setAccountId, accounts };
  }, [accountId, accounts]);

  return <AccountScopeContext.Provider value={value}>{children}</AccountScopeContext.Provider>;
}

export function useAccountScope(): AccountScope {
  return useContext(AccountScopeContext);
}
