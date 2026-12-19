/** Monday is day 0. Offsets may span weeks in either direction. */
export function weekday(offset: number): number {
  return ((offset % 7) + 7) % 7;
}
