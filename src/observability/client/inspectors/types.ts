import type { GuidanceScope, Stop } from '../../../contracts.ts';
import type { RetryPreview } from '../../model.ts';

export interface InspectorActions {
  readonly canMutate: boolean;
  readonly canExport: boolean;
  readonly canReadCode: boolean;
  readonly canWriteGuidance: boolean;
  readonly retryTarget: string | null;
  readonly retryPreview: RetryPreview | null;
  readonly retryPreviewLoading: boolean;
  readonly retryPreviewError: string | null;
  readonly onOpenRetry: (target: string) => void;
  readonly onCloseRetry: () => void;
  readonly onConfirmRetry: (
    target: string,
    options: { readonly until?: Stop; readonly model?: string; readonly guidance?: readonly string[] },
  ) => Promise<void>;
  readonly onReplanUnit: (
    unitId: string,
    options: { readonly reason?: string; readonly guidance?: readonly string[] },
  ) => Promise<void>;
  readonly onAddGuidance: (input: {
    readonly scope: GuidanceScope;
    readonly targetId?: string | null;
    readonly body: string;
  }) => Promise<void>;
  readonly onOpenTaskCode: (taskId: string, initialFile?: string) => void;
  readonly onOpenExport: () => void;
  readonly onOpenConfig?: () => void;
}
