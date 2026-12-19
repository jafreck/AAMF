import { createObservations } from './observations.ts';

export { markdown, ReportGenerator } from '../reporting/index.ts';

export function report(file: string) {
  return createObservations(file).report();
}
