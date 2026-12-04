import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Bell, BellOff, CheckCheck, Info, OctagonAlert } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { buildNotifications, readDismissed, saveDismissed, unreadNotifications } from '@/lib/notifications';
import type { Notification, NotificationSeverity } from '@/lib/notifications';
import { DASHBOARD_STALE_MS } from '@/lib/queryClient';
import { getDashboardSummary, getNotificationExtras } from '@/services/nextcrestData';

const style: Record<NotificationSeverity, { icon: typeof Info; tone: string }> = {
  critical: { icon: OctagonAlert, tone: 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300' },
  warning: { icon: AlertTriangle, tone: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300' },
  info: { icon: Info, tone: 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300' },
};

// The bell in the top bar. It opens a list of what needs attention, each linking to the place to deal with it.
// "Read" is remembered in this browser; a notification comes back as unread when its number changes.
export function NotificationPanel() {
  const [open, setOpen] = useState(false);
  const [read, setRead] = useState<Set<string>>(() => readDismissed());
  const root = useRef<HTMLDivElement>(null);

  // The bell is on every page. dashboard_summary counts the whole properties table, so the bell only asks for it when it
  // is opened, or reuses it when the Overview page has already loaded it (same query key). It used to run on every page
  // load of every tab. The light checks (sync state, alerts, failed imports) refresh every 5 minutes, not every 2.
  const queryClient = useQueryClient();
  const summaryCached = queryClient.getQueryData(['dashboard-summary']) !== undefined;
  const summary = useQuery({
    queryKey: ['dashboard-summary'],
    queryFn: getDashboardSummary,
    staleTime: DASHBOARD_STALE_MS,
    enabled: open || summaryCached,
  });
  const extras = useQuery({ queryKey: ['notification-extras'], queryFn: getNotificationExtras, staleTime: DASHBOARD_STALE_MS, refetchInterval: DASHBOARD_STALE_MS });

  const items = useMemo(
    () =>
      buildNotifications({
        followupDue: summary.data?.followup_due ?? 0,
        rehitDue: summary.data?.rehit_due ?? 0,
        wrongNumbers: summary.data?.wrong_number ?? 0,
        unreadConversations: extras.data?.unreadConversations ?? 0,
        systemAlerts: extras.data?.systemAlerts ?? [],
        importProblems: extras.data?.importProblems ?? [],
      }),
    [summary.data, extras.data],
  );
  const unread = unreadNotifications(items, read);
  // A disabled query is "pending" too; only a query that is actually fetching counts as loading.
  const loading = (summary.isFetching || extras.isPending) && items.length === 0;

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const markRead = (keys: string[]) => {
    const next = new Set([...read, ...keys]);
    setRead(next);
    saveDismissed(next, items);
  };

  const label = unread.length > 0 ? `Notifications: ${unread.length} unread` : 'Notifications';

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="relative flex h-9 w-9 items-center justify-center rounded-r-[10px] text-foreground hover:bg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Bell size={16} aria-hidden="true" />
        {unread.length > 0 && (
          <span className="absolute -right-1 -top-1.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground ring-2 ring-card">
            {unread.length > 9 ? '9+' : unread.length}
          </span>
        )}
      </button>

      {open && (
        <div role="dialog" aria-label="Notifications" className="absolute right-0 top-11 z-30 w-[22rem] max-w-[calc(100vw-1.5rem)] rounded-xl border border-border bg-card shadow-lg">
          <div className="flex items-center justify-between border-b border-border px-3.5 py-2.5">
            <h2 className="text-sm font-semibold text-foreground">
              Notifications {unread.length > 0 && <span className="ml-1 text-xs font-medium text-muted-foreground">{unread.length} unread</span>}
            </h2>
            <button
              type="button"
              onClick={() => markRead(items.map((n) => n.key))}
              disabled={unread.length === 0}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <CheckCheck size={13} aria-hidden="true" /> Mark all read
            </button>
          </div>

          <div className="max-h-[26rem] overflow-y-auto">
            {loading && <p className="px-4 py-8 text-center text-sm text-muted-foreground">Checking for updates…</p>}
            {!loading && items.length === 0 && (
              <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                <BellOff size={22} className="text-muted-foreground" aria-hidden="true" />
                <p className="text-sm font-medium text-foreground">You are all caught up</p>
                <p className="text-xs text-muted-foreground">Follow-ups, unread conversations, failed imports and system alerts show up here.</p>
              </div>
            )}
            <ul>
              {items.map((item) => (
                <NotificationRow key={item.id} item={item} unread={!read.has(item.key)} onOpen={() => { markRead([item.key]); setOpen(false); }} />
              ))}
            </ul>
          </div>

          {(summary.isError || extras.isError) && (
            <p role="alert" className="border-t border-border px-3.5 py-2 text-xs text-amber-800 dark:text-amber-300">
              Some notifications could not be loaded. Try again in a moment.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function NotificationRow({ item, unread, onOpen }: { item: Notification; unread: boolean; onOpen: () => void }) {
  const { icon: Icon, tone } = style[item.severity];
  return (
    <li className="border-b border-border last:border-b-0">
      <Link to={item.to} onClick={onOpen} className={`flex items-start gap-3 px-3.5 py-3 hover:bg-muted ${unread ? '' : 'opacity-60'}`}>
        <span className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${tone}`} aria-hidden="true">
          <Icon size={15} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            {item.title}
            {item.count !== undefined && <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-semibold text-muted-foreground">{item.count.toLocaleString('en-US')}</span>}
          </span>
          <span className="block text-xs text-muted-foreground">{item.detail}</span>
        </span>
        {unread && <span className="mt-2 h-2 w-2 shrink-0 rounded-full bg-primary" aria-label="Unread" />}
      </Link>
    </li>
  );
}
