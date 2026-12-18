import { isDeepStrictEqual } from 'node:util';
import { ObligationLedger, type ObligationStore } from '../../verification/obligation-ledger.js';
import { deleteObligationOp, getObligationRow, listObligationRows, upsertObligationOp } from './entities.js';
import { assertSynchronousLedgerOperation, type LedgerSql } from './sql.js';

export function createObligationStore(
  db: LedgerSql,
  transaction: <T>(generation: number, edit: () => T) => T,
  options: ConstructorParameters<typeof ObligationLedger>[0],
): ObligationStore {
  return {
    get: id => getObligationRow(db, id),
    list: filter => listObligationRows(db, filter).filter(record =>
      (!filter?.kind || record.kind === filter.kind) && (!filter?.ownerTaskId || record.ownerTaskId === filter.ownerTaskId)),
    edit: (generation, mutate) => transaction(generation, () => {
      const before = new Map(listObligationRows(db).map(record => [record.id, record]));
      const draft = new ObligationLedger({ waivers: options?.waivers, initialRecords: [...before.values()] });
      const result = mutate(draft);
      assertSynchronousLedgerOperation(result);
      for (const record of draft.list()) {
        if (!isDeepStrictEqual(before.get(record.id), record)) upsertObligationOp(db, generation, record);
        before.delete(record.id);
      }
      for (const id of before.keys()) deleteObligationOp(db, id);
      return result;
    }),
  };
}
