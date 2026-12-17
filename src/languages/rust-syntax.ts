/** Shared lexical and top-level statement scanning for Rust module wiring. */

export const RUST_MOD_DECL_RE = /^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+((?:r#)?[A-Za-z_][A-Za-z0-9_]*)\b/;
export const RUST_USE_STMT_RE = /^(?:(pub(?:\s*\([^)]*\))?)\s+)?use\s+([\s\S]+)$/;

/** Strip comments and literals, preserving newlines and keeping lifetimes intact. */
export function stripRustCommentsAndLiterals(source: string): string {
  const out: string[] = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1] ?? '';
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') { depth++; i += 2; }
        else if (source[i] === '*' && source[i + 1] === '/') { depth--; i += 2; }
        else {
          if (source[i] === '\n') out.push('\n');
          i++;
        }
      }
      out.push(' ');
      continue;
    }

    const prevIsIdent = i > 0 && /[A-Za-z0-9_]/.test(source[i - 1]!);
    if (!prevIsIdent && (ch === 'r' || ((ch === 'b' || ch === 'c') && next === 'r'))) {
      const rIdx = ch === 'r' ? i : i + 1;
      let hashes = 0;
      while (rIdx + 1 + hashes < len && source[rIdx + 1 + hashes] === '#') hashes++;
      if (rIdx + 1 + hashes < len && source[rIdx + 1 + hashes] === '"') {
        i = rIdx + 2 + hashes;
        while (i < len) {
          if (source[i] === '"') {
            let closeHashes = 0;
            while (closeHashes < hashes && source[i + 1 + closeHashes] === '#') closeHashes++;
            if (closeHashes === hashes) { i += 1 + hashes; break; }
          }
          if (source[i] === '\n') out.push('\n');
          i++;
        }
        out.push('""');
        continue;
      }
    }

    if (ch === '"') {
      i++;
      while (i < len && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < len) i += 2;
        else {
          if (source[i] === '\n') out.push('\n');
          i++;
        }
      }
      if (i < len) i++;
      out.push('""');
      continue;
    }

    if (ch === "'") {
      if (i + 1 < len && source[i + 1] === '\\') {
        let j = i + 2;
        const limit = Math.min(len, i + 20);
        while (j < limit && source[j] !== '\n' && source[j] !== "'") j++;
        if (j < limit && source[j] === "'") {
          out.push("''");
          i = j + 1;
          continue;
        }
      } else {
        const cp = source.codePointAt(i + 1);
        if (cp !== undefined && cp !== 0x27 && cp !== 0x0a && cp !== 0x5c) {
          const step = cp > 0xffff ? 2 : 1;
          if (i + 1 + step < len && source[i + 1 + step] === "'") {
            out.push("''");
            i += 2 + step;
            continue;
          }
        }
      }
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

/** Return brace-depth-zero statements, including module/item headers but excluding their bodies. */
export function scanRustTopLevelStatements(source: string): string[] {
  const statements: string[] = [];
  const cleaned = stripRustCommentsAndLiterals(source);
  const len = cleaned.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inUseTree = false;
  let skippingBlock = false;
  let buf = '';
  while (i < len) {
    const ch = cleaned[i]!;
    if (skippingBlock) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') {
        braceDepth--;
        if (braceDepth === 0) { skippingBlock = false; buf = ''; }
      }
      i++;
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (ch === '#' && (cleaned[i + 1] === '[' || (cleaned[i + 1] === '!' && cleaned[i + 2] === '['))) {
        let j = cleaned[i + 1] === '!' ? i + 3 : i + 2;
        let attrDepth = 1;
        while (j < len && attrDepth > 0) {
          if (cleaned[j] === '[') attrDepth++;
          else if (cleaned[j] === ']') attrDepth--;
          j++;
        }
        buf += ' ';
        i = j;
        continue;
      }
      if (ch === ';') {
        statements.push(buf.trim());
        buf = '';
        inUseTree = false;
        i++;
        continue;
      }
      if (ch === '{') {
        const trimmed = buf.trim();
        if (/^(?:pub(?:\s*\([^)]*\))?\s+)?use\b/.test(trimmed)) {
          inUseTree = true;
          braceDepth = 1;
          buf += '{';
        } else {
          statements.push(trimmed);
          buf = '';
          braceDepth = 1;
          skippingBlock = true;
        }
        i++;
        continue;
      }
    } else if (inUseTree) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      buf += ch;
      i++;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    buf += ch;
    i++;
  }
  return statements.filter(Boolean);
}
