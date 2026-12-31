export type GraphSelection =
  | { readonly kind: 'oracle' }
  | { readonly kind: 'oracle-suite'; readonly id: string }
  | { readonly kind: 'setup' }
  | { readonly kind: 'finalization' }
  | { readonly kind: 'stage-step'; readonly stage: 'setup' | 'oracle' | 'finalization'; readonly id: string }
  | { readonly kind: 'unit'; readonly id: string }
  | { readonly kind: 'task'; readonly id: string };

export type Selection =
  | GraphSelection
  | { readonly kind: 'attempt'; readonly id: number }
  | { readonly kind: 'community'; readonly id: string }
  | null;
