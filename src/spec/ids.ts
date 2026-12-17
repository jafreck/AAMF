/**
 * Zero-runtime-overhead branded domain identity types and validated
 * constructors / Zod schemas.
 *
 * Nominal brands prevent accidentally passing a `TreeOid` where a `CommitOid`
 * is expected (or a `UnitId` where a `TaskId` is expected) while remaining
 * assignable to `string` at serialization boundaries and pragmatic for short
 * synthetic identifiers in unit tests.
 *
 * @module spec/ids
 */

import { z } from 'zod';

declare const DomainIdBrand: unique symbol;

type BrandedId<Name extends string> = string & { readonly [DomainIdBrand]: Name };

export type CommitOid = BrandedId<'CommitOid'>;
export type TreeOid = BrandedId<'TreeOid'>;
export type UnitId = BrandedId<'UnitId'>;
export type TaskId = BrandedId<'TaskId'>;
export type RunId = BrandedId<'RunId'>;

function isValidDomainId(value: string): boolean {
  return value.length > 0 && value.trim() === value;
}

function createBrandedIdSpec<Name extends string>(label: Name) {
  const schema = z
    .string()
    .refine(isValidDomainId, {
      message: `${label} must be a non-empty trimmed string`,
    })
    .transform((value) => value as BrandedId<Name>);

  const parse = (value: string): BrandedId<Name> => {
    if (!isValidDomainId(value)) {
      throw new Error(`Invalid ${label}: expected a non-empty trimmed string`);
    }
    return value as BrandedId<Name>;
  };

  return { schema, parse } as const;
}

const commitOidSpec = createBrandedIdSpec('CommitOid');
const treeOidSpec = createBrandedIdSpec('TreeOid');
const unitIdSpec = createBrandedIdSpec('UnitId');
const taskIdSpec = createBrandedIdSpec('TaskId');
const runIdSpec = createBrandedIdSpec('RunId');

export const CommitOidSchema = commitOidSpec.schema;
export const TreeOidSchema = treeOidSpec.schema;
export const UnitIdSchema = unitIdSpec.schema;
export const TaskIdSchema = taskIdSpec.schema;
export const RunIdSchema = runIdSpec.schema;

export const asCommitOid: (value: string) => CommitOid = commitOidSpec.parse;
export const asTreeOid: (value: string) => TreeOid = treeOidSpec.parse;
export const asUnitId: (value: string) => UnitId = unitIdSpec.parse;
export const asTaskId: (value: string) => TaskId = taskIdSpec.parse;
export const asRunId: (value: string) => RunId = runIdSpec.parse;
