export const nativeMigrationCuts = [
  'unit.after-intent',
  'unit.after-git-cas',
  'unit.after-projection',
  'unit.after-task-wip',
  'rewind.after-fence',
  'adopt.after-git-cas',
  'stage4.serial-repair.after-git-cas',
  'stage5.cold-repair.after-git-cas',
  'stage5.final-role-repair.after-git-cas',
  'stage5.after-verified',
  'stage5.before-doc-writer',
] as const;

export type NativeMigrationCut = typeof nativeMigrationCuts[number];

export function isNativeMigrationCut(value: string | undefined): value is NativeMigrationCut {
  return nativeMigrationCuts.some(cut => cut === value);
}
