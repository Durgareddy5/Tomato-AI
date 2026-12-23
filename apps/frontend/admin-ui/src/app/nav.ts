import {
  Activity,
  FileText,
  FlaskConical,
  LayoutDashboard,
  MessagesSquare,
  ScrollText,
  Server,
  Users,
  Workflow,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** Shown only to platform admins (the server refuses the others anyway). */
  adminOnly?: boolean;
  /** One line for the command palette. */
  description: string;
  /** Active only on this exact path (the overview), not on its children. */
  end?: boolean;
}

export const NAV: ReadonlyArray<{ section: string; items: NavItem[] }> = [
  {
    section: 'Monitor',
    items: [
      {
        to: '/',
        label: 'Overview',
        icon: LayoutDashboard,
        end: true,
        description: 'Traffic, latency, errors and spend',
      },
      { to: '/traces', label: 'Traces', icon: Activity, description: 'Every gateway request' },
      {
        to: '/conversations',
        label: 'Conversations',
        icon: MessagesSquare,
        description: 'Agent sessions, turn by turn',
      },
      {
        to: '/providers',
        label: 'Providers',
        icon: Server,
        description: 'Circuit breakers, health and prices',
      },
    ],
  },
  {
    section: 'Configure',
    items: [
      {
        to: '/teams',
        label: 'Teams',
        icon: Users,
        description: 'Keys, budgets, routing, guardrails',
      },
      {
        to: '/prompts',
        label: 'Prompts',
        icon: FileText,
        description: 'Versions, labels, rollbacks',
      },
      {
        to: '/evals',
        label: 'Evaluations',
        icon: FlaskConical,
        description: 'Compare prompt versions and models',
      },
    ],
  },
  {
    section: 'Govern',
    items: [
      { to: '/audit', label: 'Audit log', icon: ScrollText, description: 'Who changed what, when' },
      {
        to: '/pipeline',
        label: 'Pipeline',
        icon: Workflow,
        adminOnly: true,
        description: 'Trace and usage streams',
      },
    ],
  },
];
