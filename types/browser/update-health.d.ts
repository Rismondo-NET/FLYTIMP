import type {
  UpdateHealthIssue,
  UpdateHealthIssueDetail,
  UpdateHealthSettings,
  EffectiveUpdateHealthSettings,
  UpdateHealthView,
  UpdateHealthFix,
  RemediationStatus,
  RemediationScript,
} from '../update-health.js';
declare global {
  type BrowserContentRefreshPreview = import('../content-refresh.js').ContentRefreshPreview;
  type BrowserContentRefreshOperation = import('../content-refresh.js').ContentRefreshOperation;
  type BrowserUpdateHealthIssue = UpdateHealthIssue;
  type BrowserUpdateHealthIssueDetail = UpdateHealthIssueDetail;
  type BrowserUpdateHealthSettings = UpdateHealthSettings;
  type BrowserUpdateHealthRemediation = UpdateHealthSettings['remediation'];
  type BrowserUpdateHealthEffectiveSettings = EffectiveUpdateHealthSettings;
  type BrowserUpdateHealthPlatformSettings = UpdateHealthSettings & {
    revision: number;
    source: {
      remediation: 'platform';
      fixWorkflow: 'platform';
      contentRefresh?: 'platform';
      staleRebuilds?: 'platform';
    };
  };
  type BrowserUpdateHealthView = UpdateHealthView;
  type BrowserUpdateHealthFix = UpdateHealthFix;
  type BrowserRemediationStatus = RemediationStatus;
  type BrowserRemediationScript = RemediationScript;
}
