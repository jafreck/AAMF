import type { Verification } from '../contracts.ts';

export type Policy = 'init' | 'plan' | 'scaffold' | 'task' | 'defer-audit' | 'unit' | 'workspace' | 'parity' | 'final';

export function requirements(policy: Policy, repairing: boolean): {
  scope: Verification['scope'];
  audit: boolean;
  settle: boolean;
} | undefined {
  switch (policy) {
    case 'init':
    case 'plan': return undefined;
    case 'scaffold':
    case 'workspace': return { scope: policy, audit: false, settle: false };
    case 'defer-audit': return { scope: 'task', audit: repairing, settle: false };
    case 'task':
    case 'unit': return { scope: policy, audit: true, settle: false };
    case 'parity': return { scope: 'workspace', audit: true, settle: true };
    case 'final': return { scope: 'cold', audit: true, settle: true };
  }
}
