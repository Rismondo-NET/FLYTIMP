export interface AssignmentVerification {
  checkedAt: string;
  attempts: number;
  deadline: string;
  expectedDigest: string;
  expectedCount: number;
  observedDigest: string;
  observedCount: number;
  differences?: string[];
  observed: { intent: string; targetType: string; groupId?: string; filterType?: string }[];
  state: 'checking' | 'waiting' | 'expired' | 'confirmed';
}
