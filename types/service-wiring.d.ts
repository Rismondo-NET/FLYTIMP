// Optional dependencies attached by createApplication after service construction.
export {};
declare module '../server/update-health.js' {
  interface UpdateHealth {
    contentRefresh?: import('../server/content-refresh.js').ContentRefresh;
  }
}
declare module '../server/deployment.js' {
  interface Deployment {
    controls?: import('../server/assignment-controls.js').AssignmentControls;
    configurationGuard?: import('./contracts.js').ConfigurationGuard;
    assertLifecycleAvailable?: import('./contracts.js').ConfigurationGuard;
  }
}
declare module '../server/worker.js' {
  interface Worker {
    assignmentSweep?: import('../server/assignment-sweep.js').AssignmentSweep;
    contentRefreshPolicy?: import('../server/content-refresh-policy.js').ContentRefreshPolicy;
    contentRefresh?: import('../server/content-refresh.js').ContentRefresh;
    contentRefreshRevisions?: import('../server/content-refresh-revisions.js').ContentRefreshRevisions;
    configurationRunning?: Set<string>;
    catalogue?: import('../server/catalogue.js').Catalogue;
    vendor?: import('../server/vendor-feed.js').VendorFeed;
    github?: import('../server/github-releases.js').GitHubReleases;
    groupDirectory?: import('../server/groups.js').GroupDirectory;
    deployment?: import('../server/deployment.js').Deployment;
    inventory?: import('../server/inventory.js').Inventory;
    storage?: import('../server/storage.js').Storage;
    platformUpdates?: import('../server/platform-updates.js').PlatformUpdates;
    maintenance?: import('../server/server-maintenance.js').ServerMaintenance;
    readiness?: import('../server/readiness.js').Readiness;
    vmValidation?: import('../server/vm-validation.js').VmValidation;
    softwareDiscovery?: import('../server/software-discovery.js').SoftwareDiscovery;
    deviceReporting?: import('../server/device-reporting.js').DeviceReporting;
    troubleshooting?: import('../server/troubleshooting.js').Troubleshooting;
    transitions?: import('../server/version-transitions.js').VersionTransitions;
    retentionRecovery?: import('../server/retention-recovery.js').RetentionRecovery;
    notifications?: import('../server/notifications.js').Notifications;
    customerReports?: import('../server/customer-reports.js').CustomerReports;
    healthGates?: import('../server/health-gates.js').HealthGates;
    updateHealth?: import('../server/update-health.js').UpdateHealth;
    updateHealthFixes?: import('../server/update-health-fixes.js').UpdateHealthFixes;
    remediations?: import('../server/remediations.js').Remediations;
    assignmentControls?: import('../server/assignment-controls.js').AssignmentControls;
    customSources?: import('../server/custom-sources.js').CustomSources;
    automationApi?: import('../server/automation-api.js').AutomationApi;
    desiredConfiguration?: import('../server/desired-configuration.js').DesiredConfiguration;
    profileDependencies?: import('../server/profile-dependencies.js').ProfileDependencies;
    intuneConfiguration?: import('../server/intune-configuration.js').IntuneConfiguration;
    packageRevisions?: import('../server/package-revisions.js').PackageRevisions;
    assignmentInheritance?: import('../server/assignment-inheritance.js').AssignmentInheritance;
    installerFamilies?: import('../server/installer-families.js').InstallerFamilies;
    permissions?: import('../server/permissions.js').PermissionCheck;
    statusAutomation?: import('../server/status-automation.js').StatusAutomation;
    riskInsight?: import('../server/risk-insight.js').RiskInsight;
    mspManagement?: import('../server/msp-management.js').MspManagement;
    mspBulk?: import('../server/msp-bulk.js').MspBulk;
    guidedDeployment?: import('../server/guided-deployment.js').GuidedDeployment;
    configurationGuard?: import('./contracts.js').ConfigurationGuard;
    packageRevisionBaseGuard?: (
      tenantId: string,
      appId: string,
      recipeId?: string,
      options?: { origin?: string; operationId?: string },
      verification?: { verificationOnly?: boolean },
    ) => void;
  }
}
declare module '../server/platform-updates.js' {
  interface PlatformUpdates {
    consoleCertificate?: import('../server/console-certificate.js').ConsoleCertificate;
  }
}
declare module '../server/readiness.js' {
  interface Readiness {
    vmValidation?: import('../server/vm-validation.js').VmValidation;
  }
}
declare module '../server/notifications.js' {
  interface Notifications {
    customerReports?: import('../server/customer-reports.js').CustomerReports;
  }
}
declare module '../server/removal.js' {
  interface Removal {
    retentionRecovery?: import('../server/retention-recovery.js').RetentionRecovery;
  }
}
declare module '../server/storage.js' {
  interface Storage {
    retentionRecovery?: import('../server/retention-recovery.js').RetentionRecovery;
  }
}
declare module '../server/assignment-controls.js' {
  interface AssignmentControls {
    configurationGuard?: import('./contracts.js').ConfigurationGuard;
  }
}
declare module '../server/status-automation.js' {
  interface StatusAutomation {
    stopped?: boolean;
  }
}
