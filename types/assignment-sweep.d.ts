export interface AssignmentSweepOutcome {
  at: string;
  outcome: 'queued' | 'differs' | 'referenced' | 'busy' | 'error';
  reason?: string;
  uncovered?: number;
}
export interface OlderAssignedVersion {
  publicationId: string;
  version: string;
  kind: 'Install' | 'Update-only';
  state: 'pending' | 'kept' | AssignmentSweepOutcome['outcome'];
  reason?: string;
}
export interface AssignmentSweepPublicationFields {
  assignmentSweep?: AssignmentSweepOutcome;
  assignmentsRetiredAt?: string;
  retiredByPublicationId?: string;
}
export interface AssignmentSweepPayload {
  sweep: true;
  automatic: true;
  supersede: false;
  policyId: string;
  directoryId: string;
  line: 'install' | 'update';
  recipeId: string;
  publicationId: string;
  successorPublicationId: string;
  expectedRows: string[];
  expectedSuccessorDigest: string;
  expectedSuccessorComparisonDigest?: string;
  expectedAssignments?: object[];
}
export interface AssignmentSweepResult {
  removed: number;
  sweepSkipped?: string;
}
