export type BannerErrorSource = 'action' | 'control' | 'snapshot' | 'lore' | 'sse';

export interface BannerErrorState {
  readonly actionError: string | null;
  readonly controlError: string | null;
  readonly snapshotError: string | null;
  readonly loreError: string | null;
  readonly sseError: string | null;
  readonly dismissedControlError: string | null;
  readonly dismissedLoreError: string | null;
}

export interface ActiveBannerError {
  readonly source: BannerErrorSource;
  readonly message: string;
}

export function createBannerErrorState(initialControlError: string | null = null): BannerErrorState {
  return {
    actionError: null,
    controlError: initialControlError,
    snapshotError: null,
    loreError: null,
    sseError: null,
    dismissedControlError: null,
    dismissedLoreError: null,
  };
}

export function resolveBannerError(state: BannerErrorState): ActiveBannerError | null {
  if (state.actionError) return { source: 'action', message: state.actionError };
  if (state.controlError && state.controlError !== state.dismissedControlError) {
    return { source: 'control', message: state.controlError };
  }
  if (state.snapshotError) return { source: 'snapshot', message: state.snapshotError };
  if (state.loreError && state.loreError !== state.dismissedLoreError) {
    return { source: 'lore', message: state.loreError };
  }
  if (state.sseError) return { source: 'sse', message: state.sseError };
  return null;
}

export function dismissBannerError(state: BannerErrorState): BannerErrorState {
  const active = resolveBannerError(state);
  if (!active) return state;
  switch (active.source) {
    case 'action':
      return { ...state, actionError: null };
    case 'control':
      return { ...state, dismissedControlError: active.message };
    case 'snapshot':
      return { ...state, snapshotError: null };
    case 'lore':
      return { ...state, dismissedLoreError: active.message };
    case 'sse':
      return { ...state, sseError: null };
  }
}

export function setControlBannerError(
  state: BannerErrorState,
  controlError: string | null,
): BannerErrorState {
  const nextDismissed = controlError !== null && controlError === state.dismissedControlError
    ? state.dismissedControlError
    : null;
  if (state.controlError === controlError && state.dismissedControlError === nextDismissed) {
    return state;
  }
  return {
    ...state,
    controlError,
    dismissedControlError: nextDismissed,
  };
}

export function setLoreBannerError(
  state: BannerErrorState,
  loreError: string | null,
): BannerErrorState {
  const nextDismissed = loreError !== null && loreError === state.dismissedLoreError
    ? state.dismissedLoreError
    : null;
  if (state.loreError === loreError && state.dismissedLoreError === nextDismissed) {
    return state;
  }
  return {
    ...state,
    loreError,
    dismissedLoreError: nextDismissed,
  };
}
