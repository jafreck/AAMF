export interface MismatchDetails {
  caseId?: string;
  phaseId?: string;
}

export class MismatchError extends Error {
  readonly exitCode = 1;
  readonly caseId?: string;
  readonly phaseId?: string;

  constructor(message: string, details: MismatchDetails = {}) {
    super(message);
    this.name = 'MismatchError';
    this.caseId = details.caseId;
    this.phaseId = details.phaseId;
  }
}

export class SetupError extends Error {
  readonly exitCode = 2;

  constructor(message: string) {
    super(message);
    this.name = 'SetupError';
  }
}
