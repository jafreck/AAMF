import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';

type Bindings = Record<string, SQLInputValue>;
type Statement = Pick<StatementSync, 'get' | 'all' | 'run'>;

/** Storage-only capability: no transaction control or connection settings. */
export interface LedgerSql {
  prepare(sql: string): Statement;
}

export function namedMutation<Params extends Bindings>(sql: string) {
  return (db: LedgerSql, params: Params) => db.prepare(sql).run(params);
}

export function assertSynchronousLedgerOperation(value: unknown): void {
  if ((typeof value === 'object' && value !== null || typeof value === 'function')
    && 'then' in value && typeof value.then === 'function') {
    throw new Error('Ledger transactions must be synchronous');
  }
}

function isNamedBindings(value: SQLInputValue | Bindings): value is Bindings {
  return value !== null && typeof value === 'object' && !ArrayBuffer.isView(value);
}

/**
 * One connection-local statement cache. Writers count affected rows rather
 * than SQLite's cumulative counter, which includes changes later rolled back.
 */
export class LedgerStatements implements LedgerSql {
  private readonly statements = new Map<string, Statement>();
  private commandChanged: boolean | undefined;

  constructor(private readonly connection: DatabaseSync) {}

  prepare(sql: string): Statement {
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const prepared = this.connection.prepare(sql);
    const statement: Statement = {
      get: prepared.get.bind(prepared),
      all: prepared.all.bind(prepared),
      run: (first?: SQLInputValue | Bindings, ...rest: SQLInputValue[]) => {
        if (this.commandChanged === undefined) throw new Error('Ledger mutation requires an active command');
        const result = first === undefined ? prepared.run()
          : isNamedBindings(first) ? prepared.run(first, ...rest)
            : prepared.run(first, ...rest);
        if (Number(result.changes) > 0) this.commandChanged = true;
        return result;
      },
    };
    if (this.statements.size >= 128) {
      const oldest = this.statements.keys().next();
      if (!oldest.done) this.statements.delete(oldest.value);
    }
    this.statements.set(sql, statement);
    return statement;
  }

  beginCommand(): void {
    if (this.commandChanged !== undefined) throw new Error('Ledger commands cannot be nested');
    this.commandChanged = false;
  }

  get changed(): boolean {
    return this.commandChanged === true;
  }

  endCommand(): void {
    this.commandChanged = undefined;
  }
}
