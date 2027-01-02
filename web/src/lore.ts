export interface LineRange {
  readonly start: number;
  readonly end: number;
}

export interface CommunityScopeCrumb {
  readonly id: string;
  readonly label: string;
}

interface Community extends CommunityScopeCrumb {
  readonly parentId: string | null;
  readonly kind: 'community' | 'file' | 'symbol_slice';
  readonly level: number;
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly totalLines: number;
  readonly hubSymbols: readonly string[];
  readonly sampleFiles: readonly string[];
  readonly canDrillDown: boolean;
  readonly unitIds: readonly string[];
  readonly hasEntryPoint: boolean;
  readonly hasSplitFile: boolean;
}

export interface DashboardLoreNode extends Community {
  readonly skipped: boolean;
}

export interface DashboardLoreGraph {
  readonly parentId: string | null;
  readonly level: number;
  readonly scope: readonly CommunityScopeCrumb[];
  readonly nodes: readonly DashboardLoreNode[];
  readonly edges: readonly { readonly from: string; readonly to: string; readonly weight: number }[];
  readonly totals: {
    readonly nodes: number;
    readonly edges: number;
    readonly files: number;
    readonly symbols: number;
    readonly lines: number;
  };
  readonly truncatedNodes: boolean;
  readonly truncatedEdges: boolean;
  readonly cycles: readonly (readonly string[])[];
}

interface CommunityFiles {
  readonly wholeFiles: readonly string[];
  readonly totalWholeFiles: number;
  readonly partialFiles: readonly {
    readonly filePath: string;
    readonly ranges: readonly LineRange[];
  }[];
  readonly totalPartialFiles: number;
}

export interface DashboardLoreCommunityDetail extends Community, CommunityFiles {
  readonly partialFiles: readonly {
    readonly filePath: string;
    readonly ranges: readonly LineRange[];
    readonly totalLines: number;
    readonly ownedLines: number;
  }[];
  readonly symbols: readonly {
    readonly id: string;
    readonly filePath: string;
    readonly name: string;
    readonly kind: string;
    readonly signature: string | null;
    readonly startLine: number;
    readonly endLine: number;
  }[];
  readonly truncatedSymbols: boolean;
  readonly unitOwnership: readonly (CommunityFiles & { readonly unitId: string })[];
}
