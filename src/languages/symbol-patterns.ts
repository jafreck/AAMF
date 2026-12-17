/** Match terms in qualified names and snake_case identifiers. */
export function sourceSymbolTerms(...terms: string[]): string {
  const escaped = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return `(?:^|[^a-zA-Z0-9])(?:${escaped.join('|')})(?:$|[^a-zA-Z0-9])`;
}

function declaration(...patterns: readonly RegExp[]): (line: string) => string | undefined {
  return (line) => {
    for (const pattern of patterns) {
      const name = pattern.exec(line)?.[1];
      if (name && name.length >= 2) return name;
    }
    return undefined;
  };
}

export const rustDeclarationSymbol = declaration(
  /^\s*(?:\/\*.*?\*\/\s*)?(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:async|unsafe|const|extern(?:\s+"[^"]+")?)\s+)*fn\s+(?:r#)?([A-Za-z_]\w*)\b/,
  /^\s*(?:\/\*.*?\*\/\s*)?(?:pub(?:\s*\([^)]*\))?\s+)?(?:struct|enum|trait|type|mod)\s+(?:r#)?([A-Za-z_]\w*)\b/,
  /^\s*(?:\/\*.*?\*\/\s*)?(?:pub(?:\s*\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?(?:r#)?([A-Za-z_]\w*)\s*(?::|=)/,
  /^\s*(?:\/\*.*?\*\/\s*)?(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:<> ,]*?\s+for\s+)?(?:[A-Za-z_]\w*::)*(?:r#)?([A-Za-z_]\w*)\s*(?=[<{]|where\b|$)/,
);

export const jsDeclarationSymbol = declaration(
  /^\s*(?:\/\*.*?\*\/\s*)?(?:(?:export|default|declare|abstract|async)\s+)*(?:function(?:\s*\*\s*|\s+)|(?:class|interface|type|enum|const|let|var)\s+)([$A-Za-z_][$\w]*)(?=\s|[<(=:;{,]|$)/,
);

export const goDeclarationSymbol = declaration(
  /^\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_]\w*)\s*(?=[[(])/,
  /^\s*(?:type|const|var)\s+([A-Za-z_]\w*)\b/,
);

export const pythonDeclarationSymbol = declaration(
  /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)\s*(?=[[( :]|$)/,
);

export const managedDeclarationSymbol = declaration(
  /^\s*(?:(?:public|protected|private|internal|static|abstract|sealed|final|partial|readonly)\s+)*(?:class|interface|struct|enum|record)\s+([A-Za-z_]\w*)\b/,
  /^\s*(?:public|protected|private|internal|static|async|virtual|override|final)\s+(?:(?:static|async|virtual|override|final)\s+)*[\w.<>,?[\]]+\s+([A-Za-z_]\w*)\s*\(/,
);

export const cFamilyDeclarationSymbol = declaration(
  /^\s*(?:typedef\s+)?(?:struct|union|enum|class)\s+([A-Za-z_]\w*)\s*(?=[{;:]|$)/,
);
