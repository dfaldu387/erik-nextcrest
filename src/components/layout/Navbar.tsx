import { useQuery } from '@tanstack/react-query';
import { Bell, CheckSquare, Menu, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AccountSwitch } from '@/components/layout/AccountSwitch';
import { UserMenu } from '@/components/layout/UserMenu';
import { DataFreshness } from '@/components/ui/DataFreshness';
import { useAuth } from '@/lib/auth';
import { DASHBOARD_STALE_MS } from '@/lib/queryClient';
import { usePermissions } from '@/lib/permissions';
import { getDashboardSummary } from '@/services/nextcrestData';

interface NavbarProps {
  onOpenMenu: () => void;
}

// Top bar: search on the left; connection status, new import, tasks and alerts, and the account menu on the right.
export function Navbar({ onOpenMenu }: NavbarProps) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [query, setQuery] = useState(params.get('q') ?? '');
  const auth = useAuth();
  const { loading: permissionsLoading, canAccess, canWrite } = usePermissions();
  const canImport = !permissionsLoading && canWrite('Data Purchases and Import');
  const canSeeFollowUps = !permissionsLoading && canAccess('Follow-ups and responders');

  // Alerts: follow-ups due, from the same database summary the Overview uses.
  const alerts = useQuery({ queryKey: ['dashboard-summary'], queryFn: getDashboardSummary, staleTime: DASHBOARD_STALE_MS });
  const alertCount = alerts.data ? alerts.data.followup_due + alerts.data.wrong_number : 0;

  const onSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const term = query.trim();
    navigate(term ? `/properties?q=${encodeURIComponent(term)}` : '/properties');
  };

  return (
    <header className="sticky top-0 z-20 flex h-16 items-center gap-2 border-b border-border bg-card/90 px-3 backdrop-blur md:px-4">
      <button type="button" onClick={onOpenMenu} className="btn-ghost h-9 w-9 p-0 lg:hidden" aria-label="Open navigation">
        <Menu size={20} aria-hidden="true" />
      </button>

      <AccountSwitch />

      <form onSubmit={onSearch} role="search" className="relative max-w-xl flex-1">
        <Search size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search APN, owner or county"
          aria-label="Search APN, owner or county"
          className="h-9 w-full rounded-[10px] border border-border bg-card pl-9 pr-11 text-sm text-foreground shadow-sm placeholder:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <kbd className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 rounded-md border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">⌘ K</kbd>
      </form>

      <div className="ml-auto flex items-center gap-2">
        <DataFreshness />
        {canImport && (
          <Link
            to="/import-export"
            className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-primary px-3 text-[13px] font-semibold text-primary-foreground shadow-glow transition-colors hover:opacity-90 sm:px-3.5"
            title="New import"
          >
            <Plus size={16} aria-hidden="true" />
            <span className="hidden sm:inline">New import</span>
            <span className="sr-only sm:hidden">New import</span>
          </Link>
        )}
        {canSeeFollowUps && (
          <div className="flex items-center rounded-[10px] border border-border bg-card" role="group" aria-label="Tasks and alerts">
            <Link to="/followups" aria-label="Tasks: follow-ups" title="Tasks: follow-ups" className="flex h-9 w-9 items-center justify-center rounded-l-[10px] text-foreground hover:bg-muted">
              <CheckSquare size={16} aria-hidden="true" />
            </Link>
            <span className="h-5 w-px bg-border" aria-hidden="true" />
            <Link
              to="/followups"
              aria-label={alertCount > 0 ? `Alerts: ${alertCount} need attention` : 'Alerts'}
              title={alertCount > 0 ? `${alertCount} follow-ups and wrong numbers need attention` : 'No alerts'}
              className="relative flex h-9 w-9 items-center justify-center rounded-r-[10px] text-foreground hover:bg-muted"
            >
              <Bell size={16} aria-hidden="true" />
              {alertCount > 0 && (
                <span className="absolute -right-1 -top-1.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground ring-2 ring-card">
                  {alertCount > 99 ? '99+' : alertCount}
                </span>
              )}
            </Link>
          </div>
        )}
        <span className="mx-0.5 hidden h-6 w-px bg-border sm:block" aria-hidden="true" />
        {auth.status === 'signed-in' && <UserMenu session={auth.session} />}
      </div>
    </header>
  );
}
