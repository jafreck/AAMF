import type { Verification } from '../contracts.ts';

export type Policy = 'init' | 'plan' | 'scaffold' | 'spine' | 'task' | 'defer-audit' | 'unit' | 'workspace' |
  'progress' | 'oracle' | 'parity' | 'verified' | 'final';

export function requirements(policy: Policy, repairing: boolean): {
  scope: Verification['scope'];
  audit: boolean;
  settle: boolean;
} | undefined {
  switch (policy) {
    case 'init':
    case 'progress':
    case 'plan': return undefined;
    case 'scaffold':
    case 'workspace': return { scope: policy, audit: false, settle: false };
    case 'spine': return { scope: 'spine', audit: repairing, settle: false };
    case 'defer-audit': return { scope: 'task', audit: repairing, settle: false };
    case 'task':
    case 'unit': return { scope: policy, audit: true, settle: false };
    case 'oracle': return { scope: 'cold', audit: false, settle: false };
    case 'parity': return { scope: 'workspace', audit: true, settle: false };
    case 'verified':
    case 'final': return { scope: 'cold', audit: true, settle: true };
  }
}
