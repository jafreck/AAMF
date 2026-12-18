export const nativeMigrationCuts = [
  'unit.before-commit',
  'unit.after-projection',
  'unit.after-task-wip',
  'rewind.after-fence',
  'adopt.before-commit',
  'stage4.serial-repair.after-commit',
  'stage5.cold-repair.after-commit',
  'stage5.final-role-repair.after-commit',
  'stage5.after-verified',
  'stage5.before-doc-writer',
  'stage5.before-acceptance',
  'stage5.after-acceptance',
] as const;

export type NativeMigrationCut = typeof nativeMigrationCuts[number];

export function isNativeMigrationCut(value: string | undefined): value is NativeMigrationCut {
  return nativeMigrationCuts.some(cut => cut === value);
}
