import type { LucideIcon } from 'lucide-react';
import {
  Ban,
  BarChart3,
  Inbox as InboxIcon,
  LayoutDashboard,
  ListFilter,
  ListTodo,
  Megaphone,
  MessageCircle,
  Plug,
  PhoneCall,
  RefreshCw,
  Search,
  ShieldCheck,
  Settings,
  ShoppingCart,
  Table2,
  Upload,
  Users,
} from 'lucide-react';

export interface NavItem {
  label: string;
  to: string;
  icon: LucideIcon;
}

export interface NavSection {
  /** Heading shown above the group; null for the top item. */
  title: string | null;
  items: NavItem[];
}

// Grouped as agreed in the Dec 3, 2026 meeting: the property database, Land Portal data work (buy, import, skip trace,
// refresh) and SmarterContact marketing are kept apart, so each team finds its tools in one place.
export const navigationSections: NavSection[] = [
  { title: null, items: [{ label: 'Overview', to: '/dashboard', icon: LayoutDashboard }] },
  {
    title: 'Property Database',
    items: [
      { label: 'Properties', to: '/properties', icon: Table2 },
      { label: 'Lists', to: '/lists', icon: ListFilter },
    ],
  },
  {
    title: 'Land Portal Data',
    items: [
      { label: 'Search & Buy', to: '/search-buy', icon: Search },
      { label: 'Check Before Buying', to: '/check-before-buying', icon: ShieldCheck },
      { label: 'Data Purchases', to: '/purchases', icon: ShoppingCart },
      { label: 'Data Import', to: '/import-export', icon: Upload },
      { label: 'Skip Tracing', to: '/skip-trace', icon: PhoneCall },
      { label: 'Data Refresh', to: '/data-refresh', icon: RefreshCw },
    ],
  },
  {
    title: 'SmarterContact Marketing',
    items: [
      { label: 'Inbox', to: '/inbox', icon: InboxIcon },
      { label: 'Campaign Performance', to: '/campaigns', icon: Megaphone },
      { label: 'Follow-ups', to: '/followups', icon: ListTodo },
      { label: 'Responders', to: '/responders', icon: MessageCircle },
      { label: 'Opt-outs', to: '/optouts', icon: Ban },
    ],
  },
  {
    title: 'Admin',
    items: [
      { label: 'Integrations', to: '/integrations', icon: Plug },
      { label: 'Reports', to: '/reports', icon: BarChart3 },
      { label: 'Team', to: '/team', icon: Users },
      { label: 'Settings', to: '/settings', icon: Settings },
    ],
  },
];

// Flat list, in menu order (used where the grouping does not matter).
export const navigation: NavItem[] = navigationSections.flatMap((s) => s.items);
