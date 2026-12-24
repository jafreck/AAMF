import type { TestReporter } from '../../contract.ts';
import { envReference, xmlSuiteTotals } from '../shared.ts';

export const pytestReporter: TestReporter = {
  id: 'pytest',
  alternateExit: 5,
  prepareCommand(command) {
    if (/[;&|`$<>\n]/.test(command)) return command;
    const prefix = command.trim();
    if (/^(?:(?:python3?|py -3) -m )?pytest\b/.test(prefix) && !/--junit-?xml\b/.test(command)) {
      return `${command} --junitxml="${envReference('AAMF_TEST_REPORT_DIR')}/tests.xml"`;
    }
    return command;
  },
  async parse(job, _stdout, _stderr, reportsDir) {
    return xmlSuiteTotals(job, false, reportsDir);
  },
};
