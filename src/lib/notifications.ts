// Builds the list shown in the notification panel from what the app already knows, and remembers what a person has read.

export type NotificationSeverity = 'critical' | 'warning' | 'info';

export interface Notification {
  id: string; // the kind of notification
  key: string; // kind + current value: when the value changes, the notification is unread again
  severity: NotificationSeverity;
  title: string;
  detail: string;
  to: string;
  count?: number;
}

export interface NotificationInput {
  followupDue: number;
  rehitDue: number;
  wrongNumbers: number;
  unreadConversations: number;
  systemAlerts: Array<{ id: string; kind: string; message: string }>;
  importProblems: Array<{ id: string; filename: string; status: string; failedRows: number }>;
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

const SEVERITY_ORDER: Record<NotificationSeverity, number> = { critical: 0, warning: 1, info: 2 };

export function buildNotifications(input: NotificationInput): Notification[] {
  const out: Notification[] = [];

  for (const alert of input.systemAlerts) {
    out.push({ id: `alert:${alert.id}`, key: `alert:${alert.id}`, severity: 'critical', title: 'System alert', detail: alert.message, to: '/integrations' });
  }
  for (const batch of input.importProblems) {
    out.push({
      id: `import:${batch.id}`,
      key: `import:${batch.id}`,
      severity: batch.status === 'failed' ? 'critical' : 'warning',
      title: batch.status === 'failed' ? 'Import failed' : 'Import finished with errors',
      detail: batch.failedRows > 0 ? `${batch.filename}: ${plural(batch.failedRows, 'row', 'rows')} failed` : batch.filename,
      to: '/import-export',
    });
  }
  if (input.followupDue > 0) {
    out.push({
      id: 'followups',
      key: `followups:${input.followupDue}`,
      severity: 'warning',
      title: 'Follow-ups due',
      detail: `${plural(input.followupDue, 'property is', 'properties are')} ready for a follow-up message`,
      to: '/followups',
      count: input.followupDue,
    });
  }
  if (input.rehitDue > 0) {
    out.push({
      id: 'rehit',
      key: `rehit:${input.rehitDue}`,
      severity: 'info',
      title: 'Re-hit due',
      detail: `${plural(input.rehitDue, 'property', 'properties')} past the 90-day wait`,
      to: '/followups',
      count: input.rehitDue,
    });
  }
  if (input.unreadConversations > 0) {
    out.push({
      id: 'unread',
      key: `unread:${input.unreadConversations}`,
      severity: 'warning',
      title: 'Unread conversations',
      detail: `${plural(input.unreadConversations, 'conversation is', 'conversations are')} waiting in the inbox`,
      to: '/inbox',
      count: input.unreadConversations,
    });
  }
  if (input.wrongNumbers > 0) {
    out.push({
      id: 'wrong',
      key: `wrong:${input.wrongNumbers}`,
      severity: 'info',
      title: 'Wrong numbers',
      detail: `${plural(input.wrongNumbers, 'phone number is', 'phone numbers are')} marked wrong`,
      to: '/responders',
      count: input.wrongNumbers,
    });
  }
  return out.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

const STORAGE_KEY = 'nextcrest-notifications-read';

export function readDismissed(storage: Pick<Storage, 'getItem'> = localStorage): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

// Keeps only keys that are still current, so the stored list cannot grow for ever.
export function saveDismissed(keys: Iterable<string>, current: Notification[], storage: Pick<Storage, 'setItem'> = localStorage): void {
  const live = new Set(current.map((n) => n.key));
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify([...keys].filter((k) => live.has(k))));
  } catch {
    // Storage can be blocked; the notifications then simply show as unread again.
  }
}

export const unreadNotifications = (items: Notification[], read: Set<string>): Notification[] => items.filter((n) => !read.has(n.key));
