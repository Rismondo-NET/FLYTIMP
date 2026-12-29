import { queueFollowupCheck } from './winget-check.js';
import { systemNow } from './clock.js';
import { registerRunningAppSettings } from './running-app-settings.js';
import { createBuildResponses } from './build-response.js';
import { assertPublicationInstallerVersion } from './installer-version-gate.js';
import { registerWorkspaceState } from './workspace-state.js';
import { assertNoStop, registerStoppedUpdates, shownRollout } from './stage-check.js';
import { newReportReading, publicRollout, resumeRingBreaker } from './ring-failure-breaker.js';
import { registerConsoleRevision } from './console-revision.js';
import { CredentialExpiry, machineCertificateExpiries } from './credential-expiry.js';
import { boundedErrorDetails } from './error-details.js';
import { jobRetryWorkflow } from './job-retry.js';
import { saveReviewedSubscription } from './deployment-flow-policy.js';
import { deploymentJobOutcome, deploymentJobOutcomeReader } from './deployment-job-outcome.js';
import { SourceFailureError } from './source-failures.js';
import { buildContext, assertCreatedContext } from './installation-context.js';
import {
  registerInstallationContext,
  assertUserInstallAllowed,
  assertRecipeWriteAllowed,
  effectiveContext,
} from './installation-context.js';
import {
  migrateSignerTrust,
  parsePublisherMismatch,
  publisherMismatchCode,
  publisherTrustPattern,
  signerTrustChange,
} from './signer-trust.js';
import { connectionFingerprint, assertConnection } from './connection-identity.js';
import { reviewedDirectory } from './write-gate.js';
import { matchesPublication } from './brand.js';
import {
  committedUpload,
  findUploadMatches,
  unresolvedUpload,
  uploadDirectory,
  uploadVisibilityDeadline,
} from './upload-state.js';
import {
  blocksLifecycle,
  currentLifecycleIdentity,
  currentLifecycleRequester,
  configurationPendingCode,
  isLifecycleConflict,
  lifecycleConflict,
  lifecycleRequesterKeys,
  lifecycleWait,
  pendingConfigurationMessage,
  pendingPublicationConfigurationMessage,
  publicationConfigurationPendingCode,
  rolloutLifecycleOrder,
  transitionHasStartedWriting,
  versionTransitionPendingCode,
  waitNamesRequester,
  withLockHolder,
} from './lifecycle-conflicts.js';
import { PlatformUpdates, registerPlatformUpdates } from './platform-updates.js';
import { Setup, registerSetup } from './setup.js';
import { HealthGates, registerHealthGates } from './health-gates.js';
import { UpdateHealth, registerUpdateHealth } from './update-health.js';
import { ContentRefreshPolicy } from './content-refresh-policy.js';
import { AssignmentSweep } from './assignment-sweep.js';
import { ContentRefresh, registerContentRefresh } from './content-refresh.js';
import {
  ContentRefreshRevisions,
  registerContentRefreshRevisions,
} from './content-refresh-revisions.js';
import { UpdateHealthFixes, registerUpdateHealthFixes } from './update-health-fixes.js';
import { Remediations, registerRemediations } from './remediations.js';
import { Troubleshooting, registerTroubleshooting } from './troubleshooting.js';
import {
  migrateProfiles,
  profileNameKey,
  profileNameSchema,
  profileWarnings,
  effectiveSettings,
} from './profiles.js';
import { assertRecipePreflight, recipePreflight } from '../public/recipe-validation.js';
import { SoftwareDiscovery, registerSoftwareDiscovery } from './software-discovery.js';
import { DeviceReporting, registerDeviceReporting } from './device-reporting.js';
import { registerDeviceLookup } from './device-lookup.js';
import { registerOnboardingBlueprints } from './onboarding-blueprints.js';
import { registerMspPhase3b } from './msp-readiness.js';
import { registerMspFleet } from './msp-fleet.js';
import {
  VersionTransitions,
  registerVersionTransitions,
  transitionAdmits,
} from './version-transitions.js';
import { RetentionRecovery, registerRetentionRecovery } from './retention-recovery.js';
import { CustomerReports, registerCustomerReports } from './customer-reports.js';
import { registerCustomerReportBranding } from './customer-report-branding.js';
import { brandingAudit } from './psadt-branding.js';
import {
  Notifications,
  registerMailServer,
  registerNotifications,
  registerMspNotifications,
} from './notifications.js';
import {
  AssignmentControls,
  registerAssignmentControls,
  updaterPolicies,
} from './assignment-controls.js';
import { runningAppProfiles } from './running-app.js';
import { ProfileDependencies } from './profile-dependencies.js';
import {
  IntuneConfiguration,
  registerIntuneConfiguration,
  intuneConfigurationIntentSchema,
} from './intune-configuration.js';
import { CustomSources, registerCustomSources } from './custom-sources.js';
import { VendorFeed, registerVendorFeed } from './vendor-feed.js';
import { GitHubReleases, registerGitHubReleases } from './github-releases.js';
import {
  Authentication,
  registerPublicAuth,
  registerAuthSettings,
  defaultAuthPolicy,
} from './auth.js';
import { directoryChangePreview } from './customer-directory.js';
import { CustomerCertificates, httpsSettings, registerHttpsSettings } from './https-settings.js';
import { ConsoleCertificate } from './console-certificate.js';
import { Readiness, registerReadiness } from './readiness.js';
import { VmValidation, registerVmValidation } from './vm-validation.js';
import { Storage, registerStorage } from './storage.js';
import { CleanupHistory, registerCleanupHistory } from './cleanup-history.js';
import { ServerMaintenance } from './server-maintenance.js';
import { registerStorageOverview } from './storage-overview.js';
import { Removal, registerRemoval } from './removal.js';
import { Inventory, registerInventory } from './inventory.js';
import { canonical, existingRecipe, recipeIdentity } from './reuse.js';
import express from 'express';
import { DesiredConfiguration, registerDesiredConfiguration } from './desired-configuration.js';
import { AutomationIdentities, registerAutomationIdentities } from './automation-identities.js';
import { AutomationApi, registerAutomationApi } from './automation-api.js';
import { AutomationOperations } from './automation-operations.js';
import { revision as automationRevision } from './portable-profiles.js';
import { automationOpenApi } from './automation-openapi.js';
import { z } from 'zod';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { getSystemErrorMap } from 'node:util';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { constants as osConstants, getPriority, setPriority } from 'node:os';
import https from 'node:https';
import http from 'node:http';
import { Store } from './store.js';
import { token, digest, passwordMatches, encrypt, requestTokenMatches } from './security.js';
import {
  changePassword,
  firstLoginPath,
  firstPasswordAvailable,
  settleFirstLogin,
} from './passwords.js';
import {
  defaults,
  tenantSchema,
  recipeSaveSchema,
  recipeEditSaveSchema,
  recipeSchema,
  recipeEditBodySchema,
  clearedRecipeFields,
  settingsSchema,
  signingSchema,
  signingDefaults,
  ringsSchema,
  uuid,
  discoveryKey,
  nextRing,
} from './domain.js';
import { GroupDirectory } from './groups.js';
import { guidedDeploymentRefusals, registerGuidedDeployment } from './guided-deployment.js';
import { Deployment, registerDeployment, missingUploadMessage } from './deployment.js';
import { bridge, redactStoredText } from './bridge.js';
import { hideAnswerCredentials } from './address-credentials.js';
import { Graph } from './graph.js';
import { effectiveAssignmentMode, usesAutomaticRings } from './automatic-rings.js';
import { profileLabel } from './profiles.js';
import { registerManagementRemoval } from './management-removal.js';
import { registerJobDismissal } from './job-dismissal.js';
import { queueOwnJob, registerJobCancel } from './job-cancel.js';
import {
  JobHistory,
  registerJobHistoryPolicy,
  registerJobHistoryProjection,
} from './job-history.js';
import { registerRingRemoval } from './ring-removal.js';
import { assertRolloutAssignmentTargets } from './rollout-assignments.js';
import { registerPackageTransfer } from './package-transfer.js';
import { Worker, missingBuildConfigurationMessage } from './worker.js';
import { PackageRevisions, registerPackageRevisions } from './package-revisions.js';
import { AssignmentInheritance } from './assignment-inheritance.js';
import { PermissionCheck, registerPermissions } from './permissions.js';
import { StatusAutomation, registerStatusAutomation } from './status-automation.js';
import {
  Attention,
  registerAttention,
  obsoleteInheritanceCopy,
  jobAttentionState,
  jobAttentionResolutions,
} from './attention.js';
import { registerSourceIssues, sourceIssueOwnsJob } from './source-issues.js';
import { InstallerFamilies, registerInstallerFamilies } from './installer-families.js';
import { UpdatePolicies, registerUpdatePolicies } from './update-policy.js';
import { BulkApplications, registerBulkApplications } from './bulk-applications.js';
import { RiskInsight, registerRiskInsight } from './risk-insight.js';
import {
  Catalogue,
  applyInstallerRule,
  publishedPackageFormat,
  settleImportedPackageFormats,
} from './catalogue.js';
import { UpstreamClient } from './upstream.js';
import { registerMsp, canAccess, adminOnly, mspOnly, mspUser } from './msp.js';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const transportErrorCodes = new Set([
  ...Array.from(getSystemErrorMap().values(), ([code]) => code),
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'GRAPH_NETWORK',
  'GRAPH_TIMEOUT',
]);

function hasTransportCause(error) {
  for (let cause = error, depth = 0; cause && depth < 8; cause = cause.cause, depth++) {
    if (cause instanceof TypeError && cause.message === 'fetch failed' && cause.cause) return true;
    if (
      depth > 0 &&
      (typeof cause.errno === 'number' ||
        cause.syscall !== undefined ||
        transportErrorCodes.has(cause.code) ||
        cause.name === 'TimeoutError' ||
        cause.name === 'AbortError')
    )
      return true;
  }
  return false;
}
const applicationVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const slowApiRequestMs = 1000;
let apiEventLoopDelay;
/** @type {import('express').RequestHandler} */
function timeApiRequest(req, res, next) {
  if (!apiEventLoopDelay) {
    apiEventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
    apiEventLoopDelay.enable();
    setInterval(() => apiEventLoopDelay.reset(), 60_000).unref();
  }
  const start = process.hrtime.bigint();
  let durationMs = 0;
  // Capture the time immediately before headers are sent, after body parsing, middleware,
  // handlers and response serialization. This also covers errors and streamed responses.
  res.writeHead = new Proxy(res.writeHead, {
    apply(writeHead, response, args) {
      const duration = (Number(process.hrtime.bigint() - start) / 1e6).toFixed(2);
      durationMs = Number(duration);
      res.setHeader('Server-Timing', `total;dur=${duration}`);
      return Reflect.apply(writeHead, response, args);
    },
  });
  res.once('finish', () => {
    if (durationMs <= slowApiRequestMs) return;
    console.warn('Slow API request', {
      method: req.method,
      route: typeof req.route?.path === 'string' ? req.route.path : '(unmatched route)',
      status: res.statusCode,
      durationMs,
      eventLoopDelayMs: Number((apiEventLoopDelay.percentile(99) / 1e6).toFixed(2)),
    });
  });
  return next();
}
/** @param {import('node:http').Server} server */
export function applyServerLimits(server) {
  server.headersTimeout = 15000;
  server.requestTimeout = 120000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 100;
  server.maxConnections = 512;
  return server;
}
function parseRingRequest(rings) {
  return ringsSchema.parse(rings, {
    errorMap: (issue, ctx) => ({
      message:
        issue.path.at(-1) === 'target' && (ctx.data === '' || ctx.data === null)
          ? 'Choose an assignment target for this stage.'
          : ctx.defaultError,
    }),
  });
}

// The editor submits defaults that a catalogue draft can omit. Apply the same
// schema defaults to both sides, including the empty nested editor sections.
function comparableRecipe(recipe, release) {
  // For an EXE, selecting automatic can supply a missing package prerequisite.
  const preflight = recipePreflight(recipe, release);
  const missing = (field) =>
    preflight.installerType === 'exe' && preflight.issues.some((issue) => issue.field === field);
  const input = {
    companyPortal: {},
    requirements: {},
    profileSettings: {},
    patch: false,
    downloadPolicy: 'source-verified',
    manualType: 'msi',
    installMode: missing('installArgs') ? undefined : 'automatic',
    uninstallMode:
      missing('uninstallFile') || missing('detectionPath')
        ? undefined
        : recipe.uninstallRegistryKey
          ? 'registry'
          : recipe.uninstallFile
            ? 'executable'
            : 'automatic',
    installArgsMode: recipe.installArgs?.trim() ? undefined : 'source',
    ...Object.fromEntries(Object.entries(recipe).filter(([, v]) => v != null && v !== '')),
  };
  // Legacy records may contain an invalid field. Keep that value for comparison
  // without disabling default expansion in unrelated fields.
  const value = Object.fromEntries(
    Object.entries(recipeSchema.innerType().shape).map(([key, field]) => {
      const normalized = field.safeParse(input[key]);
      return [key, normalized.success ? normalized.data : input[key]];
    }),
  );
  return {
    ...value,
    profileName: profileNameKey(recipe.profileName),
    installContext: effectiveContext(recipe),
    evergreenName: (recipe.evergreenName || '').toLowerCase(),
    wingetId: recipe.wingetId?.toLowerCase(),
    allowedHosts: [...new Set(recipe.allowedHosts?.map((host) => host.toLowerCase()))].sort(),
  };
}

export function unappliedRecipeSettings(existing, parsed, body, release = undefined) {
  const current = comparableRecipe(existing, release),
    requested = comparableRecipe(parsed, release);
  // Default identifies the original profile even after it has been renamed.
  if (existing.isDefaultProfile !== false && requested.profileName === 'default')
    requested.profileName = current.profileName;
  const keys = Object.keys(parsed).filter((key) => Object.hasOwn(body, key));
  if (body.recordUpdateFailures === true && !Object.hasOwn(body, 'updateResilience'))
    keys.push('updateResilience');
  // Compare line endings in values, preserving literal backslashes in scripts.
  const comparableText = (value) =>
    canonical(value)?.replace(/(\\\\)|\\r\\n/g, (_, escaped) => escaped || '\\n');
  return keys.filter((key) => comparableText(requested[key]) !== comparableText(current[key]));
}

export function createApplication(options = {}) {
  const dataDir = options.dataDir || process.env.FACTORY_DATA || join(root, 'data');
  mkdirSync(join(dataDir, 'private'), { recursive: true });
  const keyPath = join(dataDir, 'private', 'master.key');
  if (!existsSync(keyPath)) writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
  const key = readFileSync(keyPath);
  const now =
    options.now ||
    options.cleanupHistoryOptions?.now ||
    options.retentionRecoveryOptions?.now ||
    options.storageOptions?.now ||
    options.store?.now ||
    systemNow;
  const store = options.store || new Store(join(dataDir, 'factory.sqlite'), { now });
  const cleanupHistory = new CleanupHistory(store, { ...options.cleanupHistoryOptions, now });
  migrateSignerTrust(store);
  settleImportedPackageFormats(store);
  const freshInstallation = !store.get('user', 'admin');
  if (freshInstallation && !store.get('authPolicy', 'console')) {
    const file = join(dataDir, 'private', 'server.json');
    if (existsSync(file)) {
      const configured = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (configured.publicUrl) {
        const url = new URL(configured.publicUrl);
        if (
          url.protocol !== 'https:' ||
          url.username ||
          url.password ||
          url.pathname !== '/' ||
          url.search ||
          url.hash
        )
          throw Error('The installation console address must be an HTTPS origin.');
        store.put('authPolicy', { ...defaultAuthPolicy, publicUrl: url.origin });
      }
    }
  }
  if (!store.get('user', 'admin')) {
    changePassword(
      store,
      dataDir,
      { id: 'admin', name: 'Administrator', role: 'admin', tenantIds: ['*'] },
      options.password || token(),
      { actor: 'system', temporary: true },
    );
    if (!firstLoginPath(dataDir).endsWith('first-login.txt'))
      console.warn('The first password is in ' + firstLoginPath(dataDir));
  } else settleFirstLogin(store, dataDir);
  if (!store.get('user', 'admin').role)
    store.put('user', {
      ...store.get('user', 'admin'),
      name: 'Administrator',
      role: 'admin',
      tenantIds: ['*'],
    });
  const upstream =
      options.upstream ||
      new UpstreamClient({ ...options.githubOptions, ...options.upstreamOptions, now }),
    graph = options.graph || new Graph(root, key, { now }),
    worker = new Worker(store, graph, root, dataDir, options.runner, {
      now,
      upstream,
      random: options.random,
    }),
    catalogue =
      options.catalogue || new Catalogue(root, dataDir, options.runner, { now, upstream, store });
  worker.catalogue = catalogue;
  const jobHistory = new JobHistory(store);
  const github = new GitHubReleases(store, key, dataDir, { ...options.githubOptions, upstream });
  worker.github = github;
  const vendor = new VendorFeed(store, { ...options.vendorOptions, now });
  worker.vendor = vendor;
  const groups = new GroupDirectory(store, graph);
  worker.groupDirectory = groups;
  const deployment = new Deployment(store, graph);
  worker.deployment = deployment;
  const inventory = new Inventory(store, graph, deployment);
  worker.inventory = inventory;
  const storage = new Storage(store, worker, dataDir, { ...options.storageOptions, now });
  const buildResponses = createBuildResponses(() => [root, dataDir, storage.dataDir, storage.root]);
  worker.storage = storage;
  const platformUpdates = new PlatformUpdates(
    store,
    worker,
    storage,
    root,
    dataDir,
    applicationVersion,
    { now, ...options.platformUpdateOptions, key, jobHistory },
  );
  worker.platformUpdates = platformUpdates;
  const consoleCertificate = new ConsoleCertificate(store, dataDir, {
    version: applicationVersion,
    now,
    updates: platformUpdates,
    storage,
    ...options.consoleCertificateOptions,
  });
  platformUpdates.consoleCertificate = consoleCertificate;
  const maintenance = new ServerMaintenance(
    store,
    worker,
    storage,
    root,
    dataDir,
    platformUpdates,
    options.maintenanceOptions,
  );
  worker.maintenance = maintenance;
  const removal = new Removal(store, graph, worker, storage);
  const readiness = new Readiness(store, root, catalogue);
  worker.readiness = readiness;
  const vmValidation = new VmValidation(
    store,
    readiness,
    root,
    dataDir,
    key,
    options.vmValidationOptions,
  );
  readiness.vmValidation = vmValidation;
  worker.vmValidation = vmValidation;
  const softwareDiscovery = new SoftwareDiscovery(
    store,
    graph,
    catalogue,
    options.softwareDiscoveryOptions,
  );
  worker.softwareDiscovery = softwareDiscovery;
  const deviceReporting = new DeviceReporting(store, graph, options.deviceReportingOptions);
  worker.deviceReporting = deviceReporting;
  const updateHealth = new UpdateHealth(store, { deviceReporting, ...options.updateHealthOptions });
  worker.updateHealth = updateHealth;
  const troubleshooting = new Troubleshooting(
    store,
    { deviceReporting, graph, deployment, softwareDiscovery },
    options.troubleshootingOptions,
  );
  worker.troubleshooting = troubleshooting;
  const transitions = new VersionTransitions(store, graph, worker, options.transitionOptions);
  worker.transitions = transitions;
  const retentionRecovery = new RetentionRecovery(
    store,
    graph,
    worker,
    storage,
    removal,
    options.retentionRecoveryOptions,
  );
  worker.retentionRecovery = retentionRecovery;
  const notifications = new Notifications(store, graph, key, {
    now,
    ...options.notificationOptions,
  });
  worker.notifications = notifications;
  const riskInsight = new RiskInsight(store, { now, ...options.riskOptions });
  worker.riskInsight = riskInsight;
  notifications.riskInsight = riskInsight;
  const readCertificates =
    options.credentialExpiryOptions?.readCertificates ||
    (options.runner ? undefined : machineCertificateExpiries);
  const credentialExpiry = new CredentialExpiry(store, {
    httpsCertificate: () => httpsSettings(root, dataDir, store).certificate,
    readCertificates,
    now,
    ...options.credentialExpiryOptions,
  });
  worker.credentialExpiry = credentialExpiry;
  notifications.credentialExpiryManaged = true;
  const customerReports = new CustomerReports(
    store,
    { deviceReporting, softwareDiscovery, notifications, riskInsight },
    { now, ...options.customerReportOptions },
  );
  worker.customerReports = customerReports;
  notifications.customerReports = customerReports;
  const healthGates = new HealthGates(store, graph, {
    reporting: deviceReporting,
    readiness,
    notifications,
    ...options.healthGateOptions,
  });
  worker.healthGates = healthGates;
  const assignmentControls = new AssignmentControls(store, graph, deployment, inventory);
  worker.assignmentControls = assignmentControls;
  deployment.controls = assignmentControls;
  const customSources = new CustomSources(store, root, dataDir, {
    runner: options.runner,
    ...options.customSourceOptions,
  });
  worker.customSources = customSources;
  const desiredConfiguration = new DesiredConfiguration(store, graph, worker, {
    ...options.desiredConfigurationOptions,
    beforeWrite: (plan) => {
      worker.packageRevisions?.assertAvailable(plan.tenantId, plan.appId, undefined, {
        activationOnly: true,
      });
      options.desiredConfigurationOptions?.beforeWrite?.(plan);
      worker.automationApi?.drift.assertWrite(plan);
    },
  });
  worker.desiredConfiguration = desiredConfiguration;
  const baseLifecycleGuard = (tenantId, appId, recipeId, options = {}) => {
    const requester = options.requester ?? currentLifecycleRequester();
    // Ring dispatch decides with its rollout's place in line, the only one a rollout has, against
    // package updates, desired configuration plans and transitions alike.
    const order = options.rollout ? rolloutLifecycleOrder(store, options.rollout) : requester;
    // The work asking: its place in line, the rollout dispatching and the records it acts for.
    const keys = lifecycleRequesterKeys(requester, order?.id, options.rollout?.id);
    if (appId)
      worker.packageRevisions?.assertAvailable(tenantId, appId, recipeId, {
        activationOnly: true,
        exceptJob: options.exceptJob,
        requester: order,
      });
    desiredConfiguration.assertAvailable(tenantId, appId, recipeId, order, keys);
    try {
      transitions.assertAvailable(tenantId, appId, recipeId);
    } catch (error) {
      const transition =
        error.code === versionTransitionPendingCode &&
        store.get('versionTransition', error.details?.transitionId, tenantId);
      // A transition that has not written never holds back the work it waits for.
      const writing = transition && transitionHasStartedWriting(transition);
      const waitsForRequester =
        !writing && waitNamesRequester(store, tenantId, 'versionTransition', transition, keys);
      // A transition that has written lets the configuration of its own publications and the
      // settlement of an assignment write already sent through, by the same rule its own wait
      // uses; any other work waits for it.
      const identity = currentLifecycleIdentity();
      const configures =
        identity.publicationId ??
        (identity.operationId
          ? store.get('intuneConfigurationOperation', identity.operationId, tenantId)?.publicationId
          : undefined);
      const settling = identity.settlesJobId
        ? store.get('job', identity.settlesJobId, tenantId)
        : undefined;
      const admitted =
        writing && transitionAdmits(transition, { publicationId: configures, settling });
      if (
        !transition ||
        !['planned', 'active'].includes(transition.status) ||
        (blocksLifecycle(order, transition, writing) && !waitsForRequester && !admitted)
      )
        throw error;
      // The starting transition waits for earlier work. Any other reviewed transition still protects the app.
      transitions.assertAvailable(tenantId, appId, recipeId, transition.id);
    }
    const deploymentOptions = { queueDeployment: false, ...options, requester };
    retentionRecovery.assertAvailable(tenantId, appId, recipeId, deploymentOptions);
  };
  assignmentControls.configurationGuard = baseLifecycleGuard;
  deployment.configurationGuard = baseLifecycleGuard;
  const profileDependencies = new ProfileDependencies(store, deployment);
  worker.profileDependencies = profileDependencies;
  const intuneConfiguration = new IntuneConfiguration(store, graph, {
    assertAvailable: baseLifecycleGuard,
    locks: deployment.locks,
  });
  worker.intuneConfiguration = intuneConfiguration;
  transitions.options.integration = intuneConfiguration;
  const lifecycleGuard = (tenantId, appId, recipeId, configurationOperationId, options = {}) => {
    const requester = options.requester ?? currentLifecycleRequester();
    baseLifecycleGuard(tenantId, appId, recipeId, { ...options, requester });
    const profileWide = !appId && !options.newPublication && !options.queueDeployment;
    const blockingPublication = store
      .all('publication', tenantId)
      .find(
        (p) =>
          !p.deletedAt &&
          ['pending', 'failed'].includes(p.configurationStatus) &&
          ((appId && p.appId === appId) || (profileWide && recipeId && p.recipeId === recipeId)),
      );
    if (blockingPublication) {
      const uploads = store
        .jobOverviewsForRecipe(tenantId, blockingPublication.recipeId)
        .filter(
          (job) =>
            job.kind === 'publish' &&
            !job.payload.replacement &&
            job.result?.publicationId === blockingPublication.id,
        );
      const owner =
        uploads.find((job) => ['queued', 'running'].includes(job.status)) || uploads.at(-1);
      throw lifecycleConflict(
        store,
        tenantId,
        publicationConfigurationPendingCode,
        pendingPublicationConfigurationMessage,
        {
          job: owner,
          details: {
            publicationId: blockingPublication.id,
            status: blockingPublication.configurationStatus,
          },
        },
      );
    }
    const blockingOperation = intuneConfiguration
      .activeReferences(tenantId)
      .find(
        (o) =>
          !(o.id === configurationOperationId && o.origin === 'handover') &&
          blocksLifecycle(
            requester,
            o,
            o.status === 'running' ||
              o.steps.some((step) => ['running', 'completed'].includes(step.status)),
          ) &&
          ((profileWide && recipeId && o.recipeId === recipeId) ||
            (appId &&
              (o.targetAppId === appId ||
                o.sourceAppId === appId ||
                o.steps.some((s) => s.sourceAppId === appId)))),
      );
    if (blockingOperation)
      throw lifecycleConflict(
        store,
        tenantId,
        configurationPendingCode,
        pendingConfigurationMessage,
        {
          job: blockingOperation.owningJobId
            ? store.get('job', blockingOperation.owningJobId, tenantId)
            : undefined,
          recipeId: blockingOperation.recipeId,
          details: boundedErrorDetails({
            operationId: blockingOperation.id,
            origin: blockingOperation.origin || 'unknown',
            status: blockingOperation.status,
            updatedAt: blockingOperation.updatedAt,
            failureClass: blockingOperation.failureClass || 'unknown',
            owningJobId: blockingOperation.owningJobId,
            blockingJobId: blockingOperation.owningJobId,
          }),
        },
      );
  };
  deployment.assertLifecycleAvailable = lifecycleGuard;
  if (
    JSON.parse(readFileSync(join(root, 'catalog', 'recipes.json'), 'utf8')).some(
      (recipe) => effectiveContext(recipe) !== 'system',
    )
  )
    throw Error('Catalogue seeds must use system installation context');
  if (!store.get('migration', 'library-seed')) {
    for (const recipe of JSON.parse(readFileSync(join(root, 'catalog', 'recipes.json'), 'utf8')))
      store.put('library', {
        id: recipe.evergreenName,
        name: recipe.name,
        recipe: recipeSaveSchema.parse(recipe),
        revision: 1,
        createdBy: 'setup',
      });
    store.put('appSet', {
      id: 'workstation-essentials',
      name: 'Workstation essentials',
      description:
        'Chrome, Firefox and Visual Studio Code. Customize this set for your customer baseline.',
      libraryIds: ['GoogleChrome', 'MozillaFirefox', 'MicrosoftVisualStudioCode'],
      revision: 1,
    });
    store.put('migration', { id: 'library-seed' });
  }
  if (!store.get('tenant', 'local')) {
    store.put('tenant', {
      id: 'local',
      name: 'Local packaging',
      directoryId: null,
      clientId: null,
      authType: 'none',
      settings: defaults,
      connectionStatus: 'offline',
    });
    for (const recipe of JSON.parse(readFileSync(join(root, 'catalog', 'recipes.json'), 'utf8')))
      store.put('recipe', { ...recipeSaveSchema.parse(recipe), tenantId: 'local' });
  }
  migrateProfiles(store);
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.use('/api', timeApiRequest);
  // Decided when the answer is sent: a session that ended or a role that was taken away meanwhile
  // does not count. An automation identity sends revisions back, and its profiles are documents that
  // bind their credentials.
  app.use(
    hideAnswerCredentials((req) => {
      if (req.automation)
        return /^\/api\/automation\/v1\/customers\/[^/]+\/profile(?:s|-plans)(?:[/?]|$)/i.test(
          req.originalUrl,
        )
          ? 'everything'
          : 'hashes';
      if (!req.session || !authentication.sessionValid(store.get('session', req.session.id)))
        return 'nothing';
      const { role, portalOnly } = store.get('user', req.user.id);
      return ['admin', 'operator'].includes(role) && !portalOnly ? 'everything' : 'nothing';
    }),
  );
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://raw.githubusercontent.com https://github.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    if (req.path.startsWith('/api') || req.path.startsWith('/auth/'))
      res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(guidedDeploymentRefusals);
  app.use(express.json({ limit: '2mb', inflate: false }));
  app.use('/api', (req, res, next) => {
    if (['GET', 'HEAD'].includes(req.method)) return next();
    // Session access must remain available so an administrator can review and recover maintenance.
    if (
      req.method === 'POST' &&
      (['/login', '/logout'].includes(req.path) || /^\/auth\/ldap\/[^/]+$/.test(req.path))
    )
      return next();
    // Recovery clears the update lock, so both the console and automation routes must pass it.
    const platformRecovery =
      req.method === 'POST' &&
      ['/platform-updates/recover', '/automation/v1/platform-updates/recover'].includes(req.path);
    if (platformUpdates.locked && !platformRecovery)
      return res.status(409).json({
        error: 'The platform is updating. Wait for it to restart before making changes.',
        code: 'PLATFORM_BUSY',
      });
    // Collecting a report saves Intune observations. It neither reads nor edits package files.
    // Its scoped handler enforces authorization, app removal and reporting capacity.
    if (
      req.method === 'POST' &&
      /^\/tenants\/[^/]+\/deployments\/[^/]+\/reporting\/collect\/?$/i.test(req.path)
    )
      return next();
    // Revocation only updates authorization; normal authentication, CSRF and scope checks still run below.
    const retentionRevocation =
      req.method === 'DELETE' &&
      (/^\/tenants\/[^/]+\/recipes\/[^/]+\/(?:intune-)?retention\/automation\/?$/.test(req.path) ||
        /^\/tenants\/[^/]+\/intune-retention\/automation\/?$/.test(req.path) ||
        /^\/automation-identities\/[^/]+\/?$/.test(req.path));
    if (storage.locked && !retentionRevocation)
      return res.status(409).json({
        error: 'A storage operation is in progress. Retry when it finishes.',
        code: 'PLATFORM_BUSY',
      });
    storage.mutations++;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        storage.mutations--;
      }
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  });
  app.get('/api/health', (_req, res) => res.json({ status: 'ok', version: applicationVersion }));
  const authentication = new Authentication({
    store,
    key,
    now,
    protocols: options.identityProtocols,
    firstPasswordAvailable: () => firstPasswordAvailable(store, dataDir),
  });
  platformUpdates.authentication = authentication;
  let monitorPruneQueued = false;
  store.onRecordsChanged(['session', 'user', 'authPolicy', 'authProvider'], () => {
    if (monitorPruneQueued) return;
    monitorPruneQueued = true;
    setImmediate(() => {
      monitorPruneQueued = false;
      if (store.db.isOpen) platformUpdates.refreshMonitorGrants();
    }).unref();
  });
  registerPublicAuth(app, authentication);
  const automationIdentities = new AutomationIdentities(store, options.automationOptions);
  const automationApi = new AutomationApi(store, automationIdentities, {
    key,
    root,
    worker,
    customSources,
    runner: options.runner || bridge,
    ...options.automationOptions,
  });
  worker.automationApi = automationApi;
  const automationOperations = new AutomationOperations(automationApi, {
    readRevision: automationOperationRevision,
    execute: executeAutomationOperation,
    previewCampaign: previewAutomationCampaign,
    mayApprove: (user, tenantId, operation) =>
      !!user &&
      !user.disabled &&
      !user.portalOnly &&
      ['admin', 'operator'].includes(user.role) &&
      canAccess(user, tenantId) &&
      (operation !== 'campaigns' || mspUser(user)),
  });
  registerAutomationApi(app, automationApi, {
    openapi: automationOpenApi,
    operations: automationOperations,
    platformUpdates,
    consoleCertificate,
    presentJob: buildResponses.job,
    reads: {
      reporting: (tenant) => deviceReporting.dashboard(tenant.id),
      risk: (tenant) => riskInsight.view(tenant.id),
      'update-health': (tenant) => ({ issues: updateHealth.issues(tenant, true) }),
      inventory: (tenant) => softwareDiscovery.view(tenant.id),
    },
  });
  app.use('/api', (req, res, next) => {
    const cookie = (req.headers.cookie || '')
      .split(';')
      .map((x) => x.trim())
      .find((x) => x.startsWith('factory_session='))
      ?.slice(16);
    const session = cookie && store.get('session', digest(cookie));
    if (!authentication.sessionValid(session))
      return res.status(401).json({ error: 'Sign in to continue', code: 'SESSION_INVALID' });
    authentication.touch(session);
    if (
      !['GET', 'HEAD'].includes(req.method) &&
      !requestTokenMatches(req.headers['x-csrf-token'], session.csrf)
    )
      return res.status(403).json({ error: 'Invalid request token' });
    const user = store.get('user', session.userId || 'admin');
    if (!user || user.disabled)
      return res
        .status(401)
        .json({ error: 'Operator account is disabled', code: 'SESSION_INVALID' });
    if (
      user.role === 'viewer' &&
      !['GET', 'HEAD'].includes(req.method) &&
      !['/logout', '/password'].includes(req.path)
    )
      return res.status(403).json({ error: 'Viewers cannot change packages or deployments' });
    req.session = session;
    req.user = user;
    if (
      user.portalOnly &&
      !['/session', '/tenants', '/logout', '/password'].includes(req.path) &&
      !(
        ['GET', 'HEAD'].includes(req.method) &&
        /^\/tenants\/[^/]+\/customer-reports(?:\/|$)/.test(req.path)
      )
    )
      return res.status(403).json({ error: 'Customer portal accounts can access reports only' });
    // A per-app lock taken while this request runs names the operator who sent it.
    withLockHolder({ type: 'operator', id: user.id }, next);
  });
  registerAutomationIdentities(app, automationIdentities);
  app.get('/api/session', (req, res) =>
    res.json({
      csrf: req.session.csrf,
      user: req.user.id,
      name: req.user.name,
      role: req.user.role,
      portalOnly: !!req.user.portalOnly,
      tenantIds: req.user.tenantIds,
      providerId: req.session.providerId || 'local',
      firstPasswordProven: authentication.firstPasswordProven(req.session, req.user),
    }),
  );
  app.post('/api/logout', (req, res) => {
    store.remove('session', req.session.id);
    res.clearCookie('factory_session');
    res.clearCookie('factory_update_status', {
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      path: '/api/platform-updates',
    });
    res.json({ ok: true });
  });
  registerAuthSettings(app, authentication, options.entraMetadataFetch);
  registerHttpsSettings(app, root, dataDir, store, consoleCertificate);
  const customerCertificates = new CustomerCertificates(
    store,
    root,
    options.runner || bridge,
    readCertificates,
  );
  app.post('/api/customer-certificates', adminOnly, async (req, res) =>
    res.status(201).json(await customerCertificates.import(req.user.id, req.body)),
  );
  registerPlatformUpdates(app, platformUpdates);
  const setup = new Setup(store, root, dataDir, freshInstallation, {
    notificationsReady: () => notifications.configured(),
    ...options.setupOptions,
  });
  registerSetup(app, setup);
  app.get('/api/operations-guide', adminOnly, (_req, res) =>
    res.type('text/plain; charset=utf-8').sendFile('OPERATIONS.md', { root: join(root, 'docs') }),
  );
  app.get('/api/updater-policies', (_req, res) => res.json(updaterPolicies));
  app.get('/api/running-app-profiles', (_req, res) => res.json(runningAppProfiles));
  app.get('/api/desktop-shortcut-profiles', (_req, res) =>
    res.json(JSON.parse(readFileSync(join(root, 'catalog', 'desktop-shortcuts.json'), 'utf8'))),
  );
  app.put('/api/password', (req, res) => {
    if (req.user.providerId)
      return res.status(403).json({ error: 'Change your password at your identity provider' });
    const body = z
      .object({ current: z.string().max(1000).optional(), password: z.string() })
      .parse(req.body);
    const attemptKey = 'password:' + digest(req.user.id);
    if ((authentication.attempt(attemptKey)?.count || 0) >= 5)
      return res
        .status(429)
        .json({ error: 'Too many password change attempts. Try again in 15 minutes.' });
    if (body.current === undefined) {
      if (!authentication.firstPasswordProven(req.session, req.user))
        return res
          .status(403)
          .json({ error: 'Enter your current password.', details: { field: 'current' } });
    } else {
      authentication.attempt(attemptKey, true);
      if (!passwordMatches(body.current, req.user.passwordHash))
        return res
          .status(403)
          .json({ error: 'Current password is incorrect', details: { field: 'current' } });
      authentication.attempts.delete(attemptKey);
    }
    changePassword(store, dataDir, req.user, body.password, {
      actor: req.user.id,
      keepSession: req.session.id,
    });
    res.json({ ok: true });
  });
  registerMsp(app, { store, dataDir, worker, catalogue, buildResponses });
  registerMspFleet(app, { store, worker, canAccess });
  registerMspPhase3b(app, { store, worker, mspOnly, canAccess, buildResponses });
  registerPackageTransfer(app, { store, worker, storage, adminOnly });
  // Detail that only one view renders is fetched by that view. Sending it with every record
  // made a customer's state 18 MB, reloaded on sign-in, on every refresh and on every save.
  const brandingImageKeys = ['logoBase64', 'logoDarkBase64', 'bannerBase64'];
  const safeTenant = (t) => {
    const { secretEncrypted, directoryChangedAt, ...rest } = t,
      branding = rest.settings?.psadtBranding,
      brandingImages = [];
    if (branding) {
      const trimmed = { ...branding };
      for (const key of brandingImageKeys)
        if (trimmed[key] !== undefined) {
          brandingImages.push(key);
          delete trimmed[key];
        }
      rest.settings = { ...rest.settings, psadtBranding: trimmed };
    }
    const thumbprint = String(t.certificateThumbprint || '').toUpperCase(),
      certificateNotAfter = thumbprint
        ? (
            store.get('credentialCertificate', thumbprint) ??
            store.get('credentialCertificate', t.certificateThumbprint)
          )?.notAfter
        : undefined;
    return {
      ...rest,
      brandingImages,
      credentialsConfigured: !!(secretEncrypted || t.certificateThumbprint),
      connectionRevision: connectionFingerprint(t),
      ...(certificateNotAfter ? { certificateNotAfter } : {}),
    };
  };
  // A summary keeps what the job history puts into words: its labels, outcome texts and follow-up links.
  const jobResultFields = [
    'version',
    'buildJobId',
    'assignmentJobId',
    'buildId',
    'publicationId',
    'alreadyUpToDate',
    'reused',
    'assignmentCount',
    'removed',
    'previousRemoved',
    'espProfiles',
    'supersedes',
    'warnings',
    'iconFallback',
    'patchNote',
    'updaterControl',
  ];
  const sourceIssueExists = (job) =>
    sourceIssueOwnsJob(
      job,
      store.get('sourceIssue', `${job.tenantId}:${job.payload?.recipeId}`, job.tenantId),
    );
  const jobSummary = (job, resolutions, tenant, readJobOutcome) =>
    redactStoredText(jobSummaryFields(job, resolutions, tenant, readJobOutcome));
  const jobSummaryFields = (job, resolutions, tenant, readJobOutcome) => {
    const { payload, result, ...rest } = buildResponses.job({
      ...job,
      ...(readJobOutcome ? readJobOutcome(job) : deploymentJobOutcome(store, tenant, job)),
    });
    return {
      ...rest,
      ...worker.progress.view(job),
      ...jobAttentionState(job, resolutions, tenant),
      sourceIssueExists: sourceIssueExists({ ...rest, payload }),
      ...(payload
        ? {
            payload: {
              guidedId: payload.guidedId,
              recipeId: payload.recipeId,
              campaignId: payload.campaignId,
              managedCampaign: payload.managedCampaign,
              mspBulkTargetId: payload.mspBulkTargetId,
              buildId: payload.buildId,
              automatic: payload.automatic,
              ...(payload.buildAfterDiscovery ? { buildAfterDiscovery: true } : {}),
              updatesOnly: !!payload.updatesOnly,
              hasValidationOverride: !!(payload.overrideId || job.validationDecision?.overrideId),
              ...(payload.inheritance ? { inheritance: true } : {}),
              ...(payload.replacement ? { replacement: true } : {}),
              ...(payload.externalApp ? { externalApp: { name: payload.externalApp.name } } : {}),
            },
          }
        : {}),
      ...(result
        ? {
            result: Object.fromEntries(
              jobResultFields.filter((k) => result[k] !== undefined).map((k) => [k, result[k]]),
            ),
          }
        : {}),
    };
  };
  const buildSummary = ({ settings, recipe, sourceManifest, generatedScripts, ...rest }) =>
    buildResponses.build({
      ...rest,
      ...(recipe
        ? {
            recipe: {
              id: recipe.id,
              name: recipe.name,
              profileName: recipe.profileName,
              architecture: recipe.architecture,
            },
          }
        : {}),
      sourceManifestFiles: Array.isArray(sourceManifest) ? sourceManifest.length : 0,
    });
  const stateSummary = { build: buildSummary, job: jobSummary };
  app.get('/api/tenants', (req, res) =>
    res.json(
      store
        .all('tenant')
        .filter((t) => canAccess(req.user, t.id))
        .map((t) => (req.user.portalOnly ? { id: t.id, name: t.name } : safeTenant(t))),
    ),
  );
  function assertRevision(tenant, connectionRevision) {
    if (!tenant || connectionFingerprint(tenant) !== connectionRevision)
      throw Object.assign(
        Error('The connection was changed in the meantime. Close this and open it again.'),
        { status: 409, details: { connectionChanged: true } },
      );
  }
  function saveTenant(body, id, actor) {
    const value = tenantSchema.parse(body),
      old = id ? store.get('tenant', id) : null;
    if (id && !old) throw Object.assign(new Error('Customer not found'), { status: 404 });
    // A form keeps what it was opened with. It must not bring that back over a newer connection.
    if (old && body.connectionRevision !== undefined) assertRevision(old, body.connectionRevision);
    if (
      old &&
      body.expectedDirectoryId !== undefined &&
      (old.directoryId || '') !== body.expectedDirectoryId
    )
      throw Object.assign(Error('Customer directory changed. Review the change again.'), {
        status: 409,
      });
    if (old && old.directoryId !== value.directoryId) {
      const protectedPlans = [
        ...store
          .all('deploymentFlow', id)
          .filter((p) => ['active', 'attention'].includes(p.status)),
        ...desiredConfiguration.activeReferences(id),
        ...intuneConfiguration.activeReferences(id),
        ...transitions.activeReferences(id),
        ...store
          .all('contentRefreshOperation', id)
          .filter((operation) => ['queued', 'running', 'partial'].includes(operation.status)),
        ...store.all('contentRefreshPlan', id).filter((plan) => plan.status === 'building'),
        ...store
          .all('lifecycleJob', id)
          .filter((j) => !['completed', 'cancelled', 'deleted'].includes(j.status)),
      ];
      if (protectedPlans.some((p) => p.directoryId && p.directoryId !== value.directoryId))
        throw Object.assign(
          Error(
            'Finish or cancel this customer’s lifecycle plans and content refreshes before changing its directory.',
          ),
          { status: 409 },
        );
    }
    if (
      old &&
      old.directoryId !== value.directoryId &&
      body.confirmDirectoryId !== value.directoryId
    )
      throw Object.assign(
        Error('Preview the directory change and confirm the exact new directory ID.'),
        { status: 409 },
      );
    if (store.all('tenant').some((t) => t.directoryId === value.directoryId && t.id !== id))
      throw new Error('This directory already has a customer record');
    const { clientSecret, clientSecretExpiresAt, ...publicValue } = value;
    if (value.authType === 'secret' && !clientSecret && !old?.secretEncrypted)
      throw new Error('Enter a client secret or choose certificate authentication');
    if (value.authType === 'certificate' && !value.certificateThumbprint)
      throw new Error('Enter the certificate thumbprint');
    const tenant = store.put('tenant', {
      ...old,
      ...publicValue,
      id,
      clientSecretExpiresAt:
        value.authType !== 'secret' || clientSecretExpiresAt === null
          ? undefined
          : clientSecretExpiresAt
            ? new Date(clientSecretExpiresAt).toISOString()
            : !clientSecret &&
                old?.authType === 'secret' &&
                old.directoryId === value.directoryId &&
                old.clientId === value.clientId
              ? old.clientSecretExpiresAt
              : undefined,
      secretEncrypted:
        value.authType === 'secret'
          ? clientSecret
            ? encrypt(clientSecret, key)
            : old.secretEncrypted
          : undefined,
      settings: old?.settings || defaults,
      connectionStatus: 'untested',
      ...(old && old.directoryId !== value.directoryId
        ? {
            directoryChangedAt: new Date(now()).toISOString(),
            defaultAppSetId: undefined,
            defaultAppSetRevision: undefined,
            onboarding: undefined,
          }
        : {}),
    });
    store.remove('permissionCheck', tenant.id);
    graph.tokens?.delete(tenant.id);
    store.audit(actor, tenant.id, old ? 'tenant.updated' : 'tenant.created', { name: tenant.name });
    return tenant;
  }
  app.post('/api/tenants', adminOnly, (req, res) =>
    res.status(201).json(safeTenant(saveTenant(req.body, undefined, req.user.id))),
  );
  app.put('/api/tenants/:tenantId', adminOnly, (req, res) =>
    res.json(safeTenant(saveTenant(req.body, req.params.tenantId, req.user.id))),
  );
  const scoped = express.Router({ mergeParams: true });
  app.use('/api/tenants/:tenantId', scoped);
  scoped.use((req, res, next) => {
    req.tenant =
      canAccess(req.user, req.params.tenantId) && store.get('tenant', req.params.tenantId);
    if (!req.tenant) return res.status(404).json({ error: 'Customer not found' });
    next();
  });
  automationOperations.registerReview(scoped);
  app.get('/api/automation-requests', (req, res) =>
    res.json({ items: automationOperations.waiting(req.user) }),
  );
  registerInstallationContext(app, scoped, store, adminOnly);
  registerRunningAppSettings(scoped, store, adminOnly);
  const find = (kind, id, tenant) => {
    const obj = store.get(kind, id, tenant);
    if (!obj) throw Object.assign(new Error(`${kind} not found in this customer`), { status: 404 });
    return obj;
  };
  scoped.get('/directory-change-preview', adminOnly, (req, res) =>
    res.json(
      directoryChangePreview(
        store,
        req.tenant,
        tenantSchema.shape.directoryId.parse(req.query.directoryId),
      ),
    ),
  );
  registerDeployment(scoped, { store, worker, graph, find, deployment });
  registerGuidedDeployment(scoped, { store, worker, canAccess });
  const packageRevisions = new PackageRevisions(store, worker);
  worker.packageRevisions = packageRevisions;
  const contentRefresh = new ContentRefresh(store, worker, options.contentRefreshOptions);
  worker.contentRefresh = contentRefresh;
  registerContentRefresh(scoped, contentRefresh, packageRevisions);
  const contentRefreshRevisions = new ContentRefreshRevisions(
    store,
    worker,
    contentRefresh,
    packageRevisions,
  );
  worker.contentRefreshRevisions = contentRefreshRevisions;
  const contentRefreshPolicy = new ContentRefreshPolicy(
    store,
    worker,
    contentRefresh,
    contentRefreshRevisions,
  );
  worker.contentRefreshPolicy = contentRefreshPolicy;
  worker.assignmentSweep = new AssignmentSweep(store, worker);
  updateHealth.contentRefresh = contentRefresh;
  registerContentRefreshRevisions(scoped, contentRefreshRevisions);
  const updateHealthFixes = new UpdateHealthFixes(store, {
    updateHealth,
    packageRevisions,
    worker,
    ...options.updateHealthFixOptions,
  });
  worker.updateHealthFixes = updateHealthFixes;
  registerUpdateHealthFixes(scoped, { updateHealthFixes });
  const assignmentInheritance = new AssignmentInheritance(store, worker);
  worker.assignmentInheritance = assignmentInheritance;
  const permissions = new PermissionCheck(store, graph, {
    notifications,
    ...options.permissionOptions,
  });
  worker.permissions = permissions;
  const remediations =
    options.remediations ||
    new Remediations(store, graph, {
      permissions,
      updateHealth,
      ...options.remediationOptions,
    });
  worker.remediations = remediations;
  const statusAutomation = new StatusAutomation(store, {
    deviceReporting,
    softwareDiscovery,
    inventory,
    permissions,
    ...options.statusAutomationOptions,
  });
  worker.statusAutomation = statusAutomation;
  const attention = new Attention(store, {
    permissions,
    statusAutomation,
    contentRefresh,
    deployment,
    credentialExpiry,
    riskInsight,
    applicationLocks: [deployment.locks, intuneConfiguration.locks],
    now,
  });
  const updatePolicies = new UpdatePolicies(store, {
    worker,
    assignmentInheritance,
    retention: retentionRecovery,
  });
  const bulkApplications = new BulkApplications(store, {
    updatePolicies,
    worker,
    retryJob: (tenant, user, job) => retryJob(tenant, user, job),
  });
  registerRiskInsight(app, scoped, {
    riskInsight,
    adminOnly,
    mspOnly,
    revisions: packageRevisions,
    worker,
    createRecipe,
    changeRollout,
    publishBuild,
  });
  registerPermissions(scoped, { permissions });
  registerStatusAutomation(scoped, { statusAutomation });
  registerAttention(app, scoped, { attention });
  registerSourceIssues(scoped, { store });
  const installerFamilies = new InstallerFamilies(store, catalogue, worker);
  worker.installerFamilies = installerFamilies;
  registerInstallerFamilies(scoped, { installerFamilies });
  registerUpdatePolicies(scoped, { updatePolicies });
  registerBulkApplications(scoped, { bulkApplications });
  worker.packageRevisionBaseGuard = (
    tenantId,
    appId,
    recipeId,
    configurationOperationId,
    options = {},
  ) => {
    const {
      verificationOnly = false,
      requester = currentLifecycleRequester(),
      exceptJob,
    } = /** @type {{verificationOnly?: boolean, requester?: {id: string, createdAt: string}, exceptJob?: string}} */ (
      options
    );
    lifecycleGuard(tenantId, appId, recipeId, configurationOperationId, { requester, exceptJob });
    if (!verificationOnly)
      updateHealthFixes.assertPublishingAllowed(tenantId, appId, recipeId, exceptJob, requester);
  };
  const checkDeploymentLifecycle = (
    tenantId,
    appId,
    recipeId,
    configurationOperationId,
    options = {},
  ) => {
    const context = { ...options, requester: options.requester ?? currentLifecycleRequester() };
    lifecycleGuard(tenantId, appId, recipeId, configurationOperationId, context);
    packageRevisions.assertAvailable(tenantId, appId, recipeId, context);
  };
  deployment.assertLifecycleAvailable = checkDeploymentLifecycle;
  registerPackageRevisions(scoped, packageRevisions);
  registerInventory(scoped, { inventory, deployment, worker, store });
  registerStorage(app, scoped, { storage, store, find, adminOnly });
  registerStorageOverview(app, { storage, maintenance, store, adminOnly });
  registerRemoval(scoped, { removal, find });
  registerManagementRemoval(scoped, { store, ...options.managementRemovalOptions });
  registerCleanupHistory(scoped, { cleanupHistory });
  registerJobDismissal(scoped, { store, buildResponses, jobHistory });
  registerJobCancel(scoped, { store, buildResponses });
  registerJobHistoryPolicy(app, adminOnly, jobHistory);
  registerRingRemoval(scoped, { store });
  registerReadiness(app, scoped, { readiness, store, find, adminOnly });
  registerVmValidation(app, scoped, { vmValidation, adminOnly });
  registerSoftwareDiscovery(scoped, { softwareDiscovery });
  registerDeviceReporting(scoped, { deviceReporting });
  registerDeviceLookup(scoped, { store, graph, deviceReporting, canAccess, authentication });
  registerOnboardingBlueprints(app, scoped, { store, worker, notifications, adminOnly });
  registerTroubleshooting(scoped, { troubleshooting });
  registerHealthGates(scoped, { healthGates, adminOnly });
  registerStoppedUpdates(scoped, { store, worker, changeRollout });
  registerUpdateHealth(app, scoped, {
    updateHealth,
    updateHealthFixes,
    adminOnly,
    remediations,
  });
  registerRemediations(scoped, { remediations, adminOnly });
  registerVersionTransitions(scoped, { transitions });
  registerRetentionRecovery(scoped, { retentionRecovery });
  registerNotifications(scoped, { notifications });
  registerMspNotifications(app, { notifications, mspOnly, adminOnly });
  registerMailServer(app, { notifications, adminOnly });
  registerCustomerReports(scoped, { customerReports });
  registerCustomerReportBranding(app, scoped, { store, adminOnly });
  registerDesiredConfiguration(scoped, { desiredConfiguration });
  registerAssignmentControls(scoped, { assignmentControls });
  registerIntuneConfiguration(scoped, { intuneConfiguration });
  registerCustomSources(scoped, { customSources });
  registerGitHubReleases(scoped, { github });
  registerVendorFeed(scoped, vendor);
  registerConsoleRevision(scoped, store);
  registerJobHistoryProjection(scoped, jobHistory);
  registerWorkspaceState(scoped, {
    store,
    jobSummary,
    stateSummary,
    platformUpdates: {
      jobs: (tenantId) => platformUpdates.jobs(tenantId).map(buildResponses.job),
    },
    contentRefresh,
    contentRefreshRevisions,
    safeTenant,
    storage,
    groups,
    softwareDiscovery,
    statusAutomation,
    permissions,
    retentionRecovery,
  });
  scoped.get('/jobs/activity', (req, res) => {
    const rows = store.overviews('job', req.tenant.id),
      resolutions = jobAttentionResolutions(rows, store),
      recipes = store.all('recipe', req.tenant.id),
      readJobOutcome = deploymentJobOutcomeReader(store, req.tenant, { recipes }),
      applications = new Map(
        [...store.all('removedRecipe', req.tenant.id), ...recipes].map((recipe) => [
          recipe.id,
          profileLabel(recipe),
        ]),
      );
    const jobs = rows
      .map((j) => ({
        ...jobSummary(j, resolutions, req.tenant, readJobOutcome),
        ...worker.waitingFor(j, (id) => canAccess(req.user, id)),
        application:
          applications.get(j.payload?.recipeId) ||
          profileLabel(j.payload?.recipe || { name: 'Application' }),
      }))
      .concat(
        req.user.role === 'admin'
          ? platformUpdates.jobs(req.tenant.id).map(buildResponses.job)
          : [],
      );
    res.json({ jobHistoryDays: jobHistory.days(), jobs: jobHistory.list(jobs) });
  });
  scoped.get('/groups', async (req, res) =>
    res.json(await groups.refresh(req.tenant, { actor: req.user.id })),
  );
  // Signs in anew under an identity of its own. A token from before proves neither the credential
  // of today nor consent granted since, and running work keeps the token it has.
  const signInTrial = (tenant) => ({ ...tenant, id: randomUUID() });
  // Without its pending entry, a sign-in that answers too late stores nothing either.
  const endTrial = ({ id }) => {
    graph.pendingTokens?.delete(id);
    graph.tokens?.delete(id);
  };
  /** @param {any} tenant @param {string} actor @param {any} [trial] Reads with this sign-in. */
  async function testConnection(tenant, actor, trial = signInTrial(tenant)) {
    const current = () => assertConnection(store, tenant);
    try {
      await graph.request(trial, '/deviceAppManagement/mobileApps?$top=1&$select=id');
      current();
      await graph.request(trial, '/groups?$top=1&$select=id');
      current();
      await softwareDiscovery.checkPermission(tenant, trial);
      current();
      const permissionView = await permissions.check(tenant, { actor });
      const verified = store.put('tenant', {
        ...current(),
        connectionStatus: 'connected',
        connectionError: undefined,
        connectionCheckedAt: new Date(now()).toISOString(),
      });
      store.audit(actor, verified.id, 'tenant.connected');
      return { ...safeTenant(verified), permissions: permissionView };
    } catch (caught) {
      // Another connection was saved meanwhile: this result is not about it.
      const saved = current(),
        error = readableSignInError(caught);
      store.put('tenant', {
        ...saved,
        connectionStatus: 'error',
        connectionError: error.message,
        connectionCheckedAt: new Date(now()).toISOString(),
      });
      throw error;
    } finally {
      endTrial(trial);
    }
  }
  const readableSignInError = (error) =>
    error.signInRefusal ? Object.assign(Error(error.signInRefusal), { status: 400 }) : error;
  // Running work can hold the same error, so the step stands on an object of its own.
  const failedAt = (failedStep, error) =>
    Object.create(error, { details: { value: { failedStep } } });
  scoped.post('/connection-test', async (req, res) =>
    res.json(await testConnection(req.tenant, req.user.id)),
  );
  scoped.put('/client-secret', adminOnly, async (req, res) => {
    const { connectionRevision, ...entered } = z
      .object({
        connectionRevision: z.string(),
        clientSecret: tenantSchema.shape.clientSecret.unwrap().min(1),
        clientSecretExpiresAt: tenantSchema.shape.clientSecretExpiresAt,
      })
      .strict()
      .parse(req.body);
    const reviewed = () => {
      const tenant = store.get('tenant', req.tenant.id);
      assertRevision(tenant, connectionRevision);
      return tenant;
    };
    const tenant = reviewed();
    if (!tenant.directoryId || tenant.authType !== 'secret')
      throw Object.assign(Error('This customer does not sign in with a client secret.'), {
        status: 409,
      });
    const trial = signInTrial({
      ...tenant,
      secretEncrypted: encrypt(entered.clientSecret, key),
    });
    let saved;
    try {
      await graph.accessToken(trial);
      const { name, directoryId, clientId, authType } = reviewed();
      saved = saveTenant(
        { name, directoryId, clientId, authType, ...entered },
        tenant.id,
        req.user.id,
      );
    } catch (error) {
      endTrial(trial);
      throw failedAt('secret', readableSignInError(error));
    }
    try {
      res.json(await testConnection(saved, req.user.id, trial));
    } catch (error) {
      throw failedAt('connection-test', error);
    }
  });
  scoped.post('/groups/sync', async (req, res) => {
    const result = await groups.refresh(req.tenant, { force: true, actor: req.user.id });
    if (result.sync.error) throw Error(result.sync.error);
    res.json({ ...result, count: result.groups.length });
  });
  // Certificate selection has its own admin-only route; normal settings cannot change it.
  scoped.put('/settings', (req, res) => {
    const signing = req.tenant.settings?.codeSigning || signingDefaults;
    if (
      req.body.codeSigning &&
      JSON.stringify(signingSchema.parse(req.body.codeSigning)) !==
        JSON.stringify(signingSchema.parse(signing))
    )
      return res.status(403).json({
        error: 'Use the administrator Code signing settings to change the signing policy',
      });
    const value = { ...req.body, codeSigning: signing };
    for (const field of ['psadtBranding', 'uninstallDeployMode'])
      if (!Object.hasOwn(req.body, field) && req.tenant.settings?.[field] !== undefined)
        value[field] = req.tenant.settings[field];
    if (value.uninstallDeployMode === null) delete value.uninstallDeployMode;
    const settings = settingsSchema.parse(value);
    store.put('tenant', { ...req.tenant, settings });
    store.audit(req.user.id, req.tenant.id, 'settings.updated', {
      ...settings,
      ...(settings.psadtBranding ? { psadtBranding: brandingAudit(settings.psadtBranding) } : {}),
    });
    res.json(settings);
  });
  scoped.get('/signing/certificates', adminOnly, async (_req, res) =>
    res.json(await (options.runner || bridge)(root, 'SigningCertificates', {}, 60000)),
  );
  scoped.post('/signing/validate', adminOnly, async (req, res) => {
    const profile = signingSchema.parse({ ...req.body, enabled: true });
    res.json(await (options.runner || bridge)(root, 'ValidateSigning', profile, 60000));
  });
  scoped.put('/signing', adminOnly, async (req, res) => {
    const profile = signingSchema.parse(req.body);
    if (profile.enabled) await (options.runner || bridge)(root, 'ValidateSigning', profile, 60000);
    const current = store.get('tenant', req.tenant.id),
      settings = settingsSchema.parse({ ...defaults, ...current.settings, codeSigning: profile });
    store.put('tenant', { ...current, settings });
    store.audit(req.user.id, current.id, 'signing.updated', profile);
    res.json(profile);
  });
  async function validateScripts(recipe) {
    if (Object.entries(recipe).some(([k, v]) => k.endsWith('Script') && v))
      await (options.runner || bridge)(root, 'ValidateRecipe', { recipe }, 60000);
  }
  scoped.post('/scripts/validate', async (req, res) =>
    res.json(
      await (options.runner || bridge)(
        root,
        'ValidateRecipe',
        { recipe: recipeSaveSchema.parse(req.body) },
        60000,
      ),
    ),
  );
  scoped.get('/starter-recipes', (_req, res) =>
    res.json(JSON.parse(readFileSync(join(root, 'catalog', 'recipes.json'), 'utf8'))),
  );
  scoped.get('/recipes/:id/dependencies', (req, res) => {
    find('recipe', req.params.id, req.tenant.id);
    res.json(profileDependencies.view(req.tenant, req.params.id));
  });
  async function createRecipe(tenant, body, actor) {
    const parsed = recipeEditSaveSchema.parse(body);
    assertRecipeWriteAllowed(store, tenant, parsed);
    assertRecipePreflight(parsed);
    await validateScripts(parsed);
    if (parsed.source === 'github') github.credentials(tenant.id, parsed);
    if (parsed.source === 'custom')
      assertRecipePreflight(parsed, customSources.discover(tenant.id, parsed));
    const dependencyPolicy = await profileDependencies.prepare(
      tenant,
      undefined,
      body.dependencyPolicy,
      parsed,
    );
    assertRecipeWriteAllowed(store, tenant, parsed);
    const existing = existingRecipe(store, tenant.id, parsed);
    if (existing) {
      const release = store.get('release', `${tenant.id}:${existing.id}`);
      if (!release) queueFollowupCheck(worker, tenant.id, existing.id);
      // Compare only schema fields the caller supplied. Never echo values or arbitrary keys.
      const unappliedSettings = unappliedRecipeSettings(existing, parsed, body, release);
      if (dependencyPolicy) {
        const settings = ({ enabled, dependencies }) =>
          canonical({
            enabled,
            dependencies: dependencies.map(({ appId, mode }) => ({ appId, mode })),
          });
        if (
          settings(dependencyPolicy.value) !==
          settings(profileDependencies.view(tenant, existing.id))
        )
          unappliedSettings.push('dependencyPolicy');
      }
      return {
        recipe: unappliedSettings.length
          ? { ...existing, unappliedSettings: unappliedSettings.sort() }
          : existing,
        reused: true,
      };
    }
    const recipe = store.transaction(() => {
      const recipe = store.put('recipe', {
        ...parsed,
        isDefaultProfile: !store
          .all('recipe', tenant.id)
          .some(
            (r) => recipeIdentity(r) === recipeIdentity(parsed) && r.isDefaultProfile !== false,
          ),
        tenantId: tenant.id,
      });
      profileDependencies.save(tenant, recipe.id, dependencyPolicy, actor);
      queueFollowupCheck(worker, tenant.id, recipe.id);
      store.audit(actor, tenant.id, 'recipe.created', {
        recipeId: recipe.id,
        name: recipe.name,
        profileName: recipe.profileName,
      });
      return recipe;
    });
    return { recipe, reused: false };
  }
  scoped.post('/recipes', async (req, res) => {
    const { recipe, reused } = await createRecipe(req.tenant, req.body, req.user.id);
    res.status(reused ? 200 : 201).json(reused ? { ...recipe, reused } : recipe);
  });
  async function validateRecipeUpdate(tenant, old, draft) {
    const next = { ...draft, ...recipeSaveSchema.parse(draft) };

    assertRecipeWriteAllowed(store, tenant, next, old);
    const boundFormat = publishedPackageFormat(store, old);
    if (boundFormat && next.filters?.packageFormat && next.filters.packageFormat !== boundFormat)
      throw Object.assign(
        Error(
          'This profile keeps its published package format. Create a new application profile for the other installer, then remove this one.',
        ),
        { status: 409 },
      );
    if (boundFormat && old.filters?.packageFormat) next.filters.packageFormat = boundFormat;
    await validateScripts(next);
    const release =
      discoveryKey(old) === discoveryKey(next)
        ? store.get('release', `${tenant.id}:${old.id}`, tenant.id)
        : undefined;
    assertRecipePreflight(next, release);
    deployment.assertLifecycleAvailable(tenant.id, undefined, old.id);
    if (next.source === 'github') github.credentials(tenant.id, next);
    if (next.source === 'custom')
      assertRecipePreflight(next, customSources.discover(tenant.id, next));
    return next;
  }
  function auditRecipeUpdate(actor, tenantId, recipe, details) {
    store.audit(actor, tenantId, 'recipe.updated', {
      recipeId: recipe.id,
      profileName: recipe.profileName,
      ...details,
    });
  }
  scoped.put('/recipes/:id', async (req, res) => {
    const old = find('recipe', req.params.id, req.tenant.id),
      // The editor sends the updatedAt it loaded; a request without one (other clients) is not version-checked.
      loadedVersion =
        typeof req.body.loadedUpdatedAt === 'string' ? req.body.loadedUpdatedAt : undefined,
      changed = () =>
        Object.assign(Error('Application changed while saving. Reload it before saving again.'), {
          status: 409,
          code: 'RECIPE_CHANGED',
        });
    if (loadedVersion !== undefined && loadedVersion !== old.updatedAt) throw changed();
    const parsed = recipeEditBodySchema.parse({
        ...req.body,
        updateResilience: req.body.updateResilience,
        installContext:
          req.body.installContext === undefined ? old.installContext : req.body.installContext,
        profileName: req.body.profileName ?? old.profileName,
        profileSettings:
          req.body.profileSettings === undefined ? old.profileSettings : req.body.profileSettings,
      }),
      // The recipe as it will be stored: fields the request omits keep their value, emptied ones are gone.
      draft = { ...old, ...parsed };
    for (const key of clearedRecipeFields(req.body)) delete draft[key];
    // Cross-field and reserved-text rules decide on the recipe as it will be stored, not on the request body.
    const next = await validateRecipeUpdate(req.tenant, old, draft);
    const dependencyPolicy = await profileDependencies.prepare(
      req.tenant,
      old.id,
      req.body.dependencyPolicy,
      next,
    );
    deployment.assertLifecycleAvailable(req.tenant.id, undefined, old.id);
    const recipe = store.transaction(() => {
      // Checked in the transaction that writes, so a save that lost the race stores nothing.
      const current = store.get('recipe', old.id, req.tenant.id);
      if (
        current?.updatedAt !== old.updatedAt ||
        (loadedVersion !== undefined && current.updatedAt !== loadedVersion)
      )
        throw changed();
      const recipe = store.put('recipe', next);
      profileDependencies.save(req.tenant, recipe.id, dependencyPolicy, req.user.id);
      if (discoveryKey(old) !== discoveryKey(recipe)) {
        store.remove('release', `${req.tenant.id}:${recipe.id}`);
        queueFollowupCheck(worker, req.tenant.id, recipe.id);
      }
      auditRecipeUpdate(req.user.id, req.tenant.id, recipe, signerTrustChange(old, recipe));
      return recipe;
    });
    res.json(recipe);
  });
  scoped.post('/recipes/:id/clone', (req, res) => {
    const old = find('recipe', req.params.id, req.tenant.id),
      profileName = profileNameSchema.parse(req.body.profileName);
    assertUserInstallAllowed(store, req.tenant, old);
    let recipe;
    store.transaction(() => {
      recipe = store.put('recipe', {
        ...recipeSaveSchema.parse(old),
        profileName,
        isDefaultProfile: false,
        tenantId: req.tenant.id,
      });
      profileDependencies.clone(req.tenant, old.id, recipe.id);
      for (const binding of store
        .all('intuneConfiguration', req.tenant.id)
        .filter((b) => b.recipeId === old.id && b.directoryId === req.tenant.directoryId)) {
        store.put('intuneConfiguration', {
          ...binding,
          id: digest(
            JSON.stringify([req.tenant.id, req.tenant.directoryId, recipe.id, binding.purpose]),
          ),
          recipeId: recipe.id,
        });
      }
      queueFollowupCheck(worker, req.tenant.id, recipe.id);
      store.audit(req.user.id, req.tenant.id, 'profile.cloned', {
        recipeId: recipe.id,
        sourceProfileId: old.id,
        profileName,
      });
    });
    res.status(201).json(recipe);
  });
  scoped.put('/recipes/:id/profile', (req, res) => {
    const old = find('recipe', req.params.id, req.tenant.id),
      profileName = profileNameSchema.parse(req.body.profileName);
    const recipe = store.transaction(() => {
      const recipe = store.put('recipe', { ...old, profileName });
      store.audit(req.user.id, req.tenant.id, 'profile.renamed', {
        recipeId: old.id,
        previousName: old.profileName,
        profileName,
      });
      return recipe;
    });
    res.json(recipe);
  });
  scoped.post('/recipes/:id/targeting-preview', async (req, res) => {
    find('recipe', req.params.id, req.tenant.id);
    const targets = z
      .array(
        z.object({
          target: z.enum(['groups', 'allDevices']),
          groupIds: z.array(uuid).default([]),
          excludeGroupIds: z.array(uuid).default([]),
        }),
      )
      .max(10)
      .parse(req.body.targets || []);
    res.json({
      warnings: await profileWarnings(store, req.tenant, req.params.id, targets, graph),
      limitation:
        'Different groups may contain the same devices. Exclusions, filters and membership are not evaluated.',
    });
  });
  scoped.post('/recipes/:id/discover', (req, res) => {
    assertUserInstallAllowed(store, req.tenant, find('recipe', req.params.id, req.tenant.id));
    store.audit(req.user.id, req.tenant.id, 'discover.requested', { recipeId: req.params.id });
    res
      .status(202)
      .json(
        queueOwnJob(store, req.tenant.id, () =>
          worker.queueDiscovery(req.tenant.id, req.params.id, {}, 'operator'),
        ),
      );
  });
  function currentRecipeRelease(tenant, recipe) {
    const release = store.get('release', `${tenant.id}:${recipe.id}`, tenant.id);
    if (!release || (release.discoveryKey && release.discoveryKey !== discoveryKey(recipe))) return;
    const checkedAt = Date.parse(release.checkedAt);
    if (
      Number.isFinite(checkedAt) &&
      now() - checkedAt <= (tenant.settings?.catalogIntervalHours || 24) * 3600000
    )
      return release;
  }
  function queueProfileBuild(tenant, id, actor) {
    const recipe = find('recipe', id, tenant.id),
      release = currentRecipeRelease(tenant, recipe);
    worker.assertInstallationContext('build', tenant.id, { recipeId: recipe.id, recipe });
    store.audit(actor, tenant.id, 'build.requested', { recipeId: recipe.id });
    if (!release)
      return worker.queueDiscovery(tenant.id, recipe.id, { buildAfterDiscovery: true }, 'operator');
    return worker.enqueue(
      'build',
      tenant.id,
      { recipeId: recipe.id, recipe, release, settings: effectiveSettings(tenant, recipe) },
      'operator',
    );
  }
  scoped.post('/recipes/:id/build', (req, res) =>
    res
      .status(202)
      .json(
        queueOwnJob(store, req.tenant.id, () =>
          queueProfileBuild(req.tenant, req.params.id, req.user.id),
        ),
      ),
  );
  scoped.get('/recipes/:id/inheritance-preview/:publicationId', async (req, res) => {
    find('recipe', req.params.id, req.tenant.id);
    res.json(
      await assignmentInheritance.snapshot(req.tenant, req.params.id, req.params.publicationId),
    );
  });
  scoped.get('/recipes/:id/inheritance-preview', async (req, res) => {
    find('recipe', req.params.id, req.tenant.id);
    res.json(await assignmentInheritance.snapshots(req.tenant, req.params.id));
  });
  scoped.put('/recipes/:id/subscription', async (req, res) =>
    res.json(
      await updatePolicies.saveSubscription(req.tenant, req.params.id, req.body, req.user.id),
    ),
  );
  scoped.put('/recipes/:id/rings', (req, res) => {
    find('recipe', req.params.id, req.tenant.id);
    const old = store.get('subscription', `${req.tenant.id}:${req.params.id}`),
      rings = req.body.rings === null ? null : parseRingRequest(req.body.rings);
    if (
      usesAutomaticRings(old) &&
      ringsSchema
        .parse(rings || store.get('ringTemplate', req.tenant.id)?.rings)
        .some((r) => r.intent !== 'required')
    )
      throw Error('Automatic update rollouts need Required assignment rings');
    const value = store.transaction(() => {
      const value = saveReviewedSubscription(store, old, {
        enabled: false,
        autoBuild: false,
        autoPublish: false,
        assignmentMode: 'none',
        ...old,
        ...(old?.autoPublish && { assignmentMode: effectiveAssignmentMode(old) }),
        id: `${req.tenant.id}:${req.params.id}`,
        tenantId: req.tenant.id,
        recipeId: req.params.id,
        rings,
      });
      store.audit(req.user.id, req.tenant.id, 'profile.rings.configured', {
        recipeId: req.params.id,
        rings,
      });
      return value;
    });
    res.json(value);
  });
  scoped.get('/builds/:id/download', (req, res, next) => {
    // A package holds the scripts of its profile as they were entered.
    if (req.user.role === 'viewer')
      return res
        .status(403)
        .json({ error: 'Only operators and administrators can download packages.' });
    const build = find('build', req.params.id, req.tenant.id),
      release = storage.lease(build, res);
    res.download(build.packagePath, (error) => {
      release();
      if (error) next(error);
    });
  });
  scoped.get('/builds/:id', (req, res) =>
    res.json(buildResponses.build(find('build', req.params.id, req.tenant.id))),
  );
  scoped.get('/jobs/:id', (req, res) => {
    const job = find('job', req.params.id, req.tenant.id),
      resolutions = jobAttentionResolutions(store.all('job', req.tenant.id), store);
    res.json({
      ...buildResponses.job({ ...job, ...deploymentJobOutcome(store, req.tenant, job) }),
      ...worker.progress.view(job),
      ...worker.waitingFor(job, (id) => canAccess(req.user, id)),
      ...jobAttentionState(job, resolutions, req.tenant),
      sourceIssueExists: sourceIssueExists(job),
      ...(jobHistory.expiredManualDismissal(job) ? { restoreExpired: true } : {}),
    });
  });
  const publisherConfirmation = z
    .object({
      actualCN: z.string().min(1).max(2000),
      actualO: z.string().min(1).max(2000),
      actualIssuer: z.string().min(1).max(2000),
      expectedPattern: z.string().min(1).max(200),
      expectedIssuer: z.string().max(2000),
      replaceIssuer: z.boolean(),
    })
    .strict();
  function publisherBuildRelease(tenant, recipe, job) {
    const release = currentRecipeRelease(tenant, recipe),
      // Managed discovery checkpoints keep the provider result without the release record metadata.
      installer = ({
        id,
        tenantId,
        recipeId,
        discoveryKey,
        checkedAt,
        checkedBy,
        updatedAt,
        ...value
      }) => canonical(value);
    if (
      !release ||
      installer(applyInstallerRule(recipe, release)) !== installer(job.payload.release)
    )
      return;
    const jobs = store.overviews('job', tenant.id),
      failedAt = Date.parse(job.finishedAt);
    if (
      !Number.isFinite(failedAt) ||
      jobAttentionResolutions(jobs, store).has(job.id) ||
      jobs.some(
        (other) =>
          other.kind === 'build' &&
          other.payload?.recipeId === recipe.id &&
          ['succeeded', 'recovered'].includes(other.status) &&
          Date.parse(other.finishedAt) > failedAt,
      )
    )
      return;
    // A successful package can outlive its job in history.
    if (
      store
        .overviews('build', tenant.id)
        .some(
          (build) =>
            build.recipeId === recipe.id &&
            (!build.status || ['succeeded', 'completed'].includes(build.status)) &&
            Date.parse(build.finishedAt || build.createdAt) > failedAt,
        )
    )
      return;
    return release;
  }
  scoped.post('/jobs/:id/trust-publisher', adminOnly, async (req, res) => {
    const { tenant, user } = req,
      job = find('job', req.params.id, tenant.id),
      snapshot = job.payload?.recipe,
      details = parsePublisherMismatch(job.error, snapshot);
    if (
      job.kind !== 'build' ||
      job.status !== 'failed' ||
      job.code !== publisherMismatchCode ||
      !details ||
      canonical(job.details) !== canonical(details) ||
      !job.payload.release
    )
      throw Error('This build has no verified publisher mismatch to approve.');
    const { replaceIssuer, ...confirmed } = publisherConfirmation.parse(req.body),
      changed = () =>
        Object.assign(
          Error(
            'The application or certificate evidence changed. Run a new build before approving its publisher.',
          ),
          { status: 409, code: 'PUBLISHER_TRUST_CHANGED' },
        );
    if (Object.entries(confirmed).some(([key, value]) => details[key] !== value)) throw changed();
    const workflow = jobRetryWorkflow(job);
    const old = store.get('recipe', job.payload.recipeId, tenant.id),
      authored = job.payload.runningAppDefaultInputs
        ? { ...snapshot, runningApp: job.payload.runningAppDefaultInputs.runningApp }
        : snapshot;
    if (
      !old ||
      old.signerPattern !== details.expectedPattern ||
      (old.signerIssuer || '') !== details.expectedIssuer ||
      old.requireSignature !== true ||
      (!job.payload.managedCampaign &&
        (!snapshot.updatedAt || canonical(old) !== canonical(authored))) ||
      !publisherBuildRelease(tenant, old, job)
    )
      throw changed();
    if (!workflow && job.payload.campaignId)
      throw Error(
        'This legacy campaign has no resumable build checkpoint. Review it in Application sets, then start a new campaign with the current profile.',
      );
    if (job.payload.mspBulkTargetId)
      throw Error(
        'This bulk assignment has no build checkpoint. Review the operation in Application sets.',
      );
    const signerPattern = publisherTrustPattern(details);
    if (replaceIssuer && !details.expectedIssuer)
      throw Error('This application does not have a pinned issuer to replace.');
    if (!replaceIssuer && details.mismatches.includes('issuer'))
      throw Error('Confirm replacement of the pinned issuer to retry this build.');
    const next = await validateRecipeUpdate(tenant, old, {
      ...old,
      signerPattern,
      ...(replaceIssuer ? { signerIssuer: details.actualIssuer } : {}),
    });
    const queued = store.transaction(() => {
      const liveTenant = store.get('tenant', tenant.id);
      if (
        !liveTenant ||
        liveTenant.directoryId !== tenant.directoryId ||
        canonical(store.get('recipe', old.id, tenant.id)) !== canonical(old) ||
        canonical(store.get('job', job.id, tenant.id)) !== canonical(job)
      )
        throw changed();
      const release = publisherBuildRelease(liveTenant, old, job);
      if (!release) throw changed();
      deployment.assertLifecycleAvailable(tenant.id, undefined, old.id);
      const saveRecipe = () => {
        const recipe = store.put('recipe', {
          ...old,
          signerPattern: next.signerPattern,
          ...(replaceIssuer ? { signerIssuer: next.signerIssuer } : {}),
        });
        auditRecipeUpdate(user.id, tenant.id, recipe, {
          source: 'publisher-trust',
          jobId: job.id,
          before: { signerPattern: old.signerPattern, signerIssuer: old.signerIssuer || '' },
          after: { signerPattern: recipe.signerPattern, signerIssuer: recipe.signerIssuer || '' },
        });
        return recipe;
      };
      if (workflow === 'deployment workflow') {
        const flow = worker.guidedDeployment.resume(tenant.id, job.payload.guidedId, {
          jobId: job.id,
          release,
          saveRecipe,
        });
        return find('job', flow.jobId, tenant.id);
      }
      if (job.payload.managedCampaign)
        return worker.mspManagement.resumePublisherBuild(
          job,
          authored,
          release,
          user.id,
          saveRecipe,
        );
      const recipe = saveRecipe();
      // An automatic build stays automatic, so its package follows the current publishing policy.
      return worker.enqueue(
        'build',
        tenant.id,
        {
          recipeId: recipe.id,
          recipe,
          release,
          settings: effectiveSettings(liveTenant, recipe),
          retryOf: job.id,
          forceBuild: job.payload.forceBuild,
          ...(job.payload.automatic && !job.payload.campaignId ? { automatic: true } : {}),
        },
        'operator',
      );
    });
    res.status(202).json(buildResponses.job(queued));
  });
  scoped.get('/psadt-branding', (req, res) => res.json(req.tenant.settings?.psadtBranding || {}));
  scoped.get('/builds/:id/icon', (req, res) => {
    const build = find('build', req.params.id, req.tenant.id);
    res.type('png').sendFile(resolve(build.iconPath));
  });
  async function publishBuild(tenant, id, body, actor, beforeWrite = () => {}) {
    const build = find('build', id, tenant.id),
      { updatesOnly } = z.object({ updatesOnly: z.boolean() }).parse(body);
    worker.assertInstallationContext('publish', tenant.id, {
      recipeId: build.recipeId,
      buildId: build.id,
    });
    storage.requireAvailable(build);
    readiness.assertPublish(build, { updatesOnly, overrideId: body.overrideId });
    const existing = await inventory.publication(tenant, build, updatesOnly);
    beforeWrite();
    if (existing) {
      const configured =
        existing.configurationStatus && existing.configurationStatus !== 'completed'
          ? await worker.configurePublication(tenant, existing, build, beforeWrite)
          : existing;
      return { status: 200, body: { ...configured, reused: true } };
    }
    if (build.updatesSupported === false && updatesOnly)
      throw Error(
        'Configure a version probe or custom update requirement before Update publishing',
      );
    if (body.allowDuplicate !== true) {
      const duplicates = await inventory.duplicates(tenant, build, updatesOnly);
      if (duplicates.length)
        return {
          status: 409,
          body: {
            error:
              'This app version already exists in Intune. Review Deployments, link the existing app, or explicitly choose a separate publication.',
            duplicates,
          },
        };
    }
    const pending = store
      .all('job', tenant.id)
      .find(
        (j) =>
          j.kind === 'publish' &&
          j.payload.buildId === build.id &&
          j.payload.updatesOnly === updatesOnly &&
          reviewedDirectory(tenant, { directoryId: uploadDirectory(j), createdAt: j.createdAt }) ===
            tenant.directoryId &&
          ['queued', 'running'].includes(j.status),
      );
    if (pending) return { status: 202, body: pending };
    const attempts = store
      .all('job', tenant.id)
      .filter(
        (j) =>
          j.kind === 'publish' &&
          !j.payload?.replacement &&
          j.payload.buildId === build.id &&
          (!uploadDirectory(j) || uploadDirectory(j) === tenant.directoryId) &&
          !!j.payload.updatesOnly === updatesOnly,
      );
    for (const linked of attempts.filter(
      (j) => j.result?.publicationId && ['failed', 'interrupted'].includes(j.status),
    )) {
      const missing = await deployment.missingUpload(tenant, linked);
      if (missing) throw Error(missingUploadMessage(missing));
    }
    const unresolved = attempts.find(unresolvedUpload);
    if (unresolved) {
      const missing = await deployment.missingUpload(tenant, unresolved);
      throw new Error(
        missing
          ? missingUploadMessage(missing)
          : 'An earlier upload is unresolved. Reconcile that job with its Intune app ID before creating another upload.',
      );
    }
    beforeWrite();
    store.audit(actor, tenant.id, 'publish.requested', {
      buildId: build.id,
      updatesOnly,
    });
    const payload = {
      recipeId: build.recipeId,
      directoryId: tenant.directoryId || null,
      buildId: build.id,
      updatesOnly,
      allowDuplicate: body.allowDuplicate === true,
      publicationKey: randomUUID(),
      overrideId: body.overrideId,
    };
    checkDeploymentLifecycle(tenant.id, undefined, build.recipeId, undefined, {
      queueDeployment: true,
      newPublication: true,
      version: build.release?.version,
    });
    readiness.claimOverride(build, payload);
    return { status: 202, body: worker.enqueue('publish', tenant.id, payload, 'operator') };
  }
  scoped.post('/builds/:id/publish', async (req, res) => {
    const result = await publishBuild(req.tenant, req.params.id, req.body, req.user.id);
    res.status(result.status).json(result.body);
  });
  // Retrying one job. The job view and bulk retries on the Applications list share these rules.
  const retryJob = async (tenant, user, job) => {
    const workflow = jobRetryWorkflow(job);
    if (workflow === 'deployment workflow')
      throw Error('Continue this job from its deployment workflow.');
    if (workflow)
      throw new Error(
        'Resume this campaign target from its reviewed checkpoint in Application sets.',
      );
    if (!['failed', 'interrupted'].includes(job.status))
      throw new Error('Only failed or interrupted jobs can be retried');
    if (obsoleteInheritanceCopy(job, store))
      throw Object.assign(Error('This version was skipped. No retry is needed.'), { status: 409 });
    if (job.kind === 'publish') {
      if (job.payload.replacement)
        throw Object.assign(Error('Use Continue update to retry this package replacement.'), {
          status: 409,
        });
      worker.assertInstallationContext('publish', tenant.id, job.payload);
      if (job.result?.publicationId)
        throw Error('This upload is already linked. Retry its configuration from the publication.');
      if (unresolvedUpload(job) || job.uploadAttempted !== false)
        throw new Error(
          'An uncertain upload must be reconciled with Find upload before trying the package again.',
        );
      checkDeploymentLifecycle(tenant.id, undefined, job.payload.recipeId, undefined, {
        queueDeployment: true,
        newPublication: !job.payload.replacement,
        version: store.get('build', job.payload.buildId, tenant.id)?.release?.version,
      });
      assertUploadDirectory(tenant, job);
      if (!job.payload.automatic) {
        const pending = store
          .all('job', tenant.id)
          .find(
            (candidate) =>
              candidate.kind === 'publish' &&
              candidate.payload?.publicationKey === job.payload.publicationKey &&
              ['queued', 'running'].includes(candidate.status),
          );
        if (pending) return pending;
      }
      const fresh = job.payload.automatic
        ? worker.automaticPublishRetry(tenant, job, 'operator')
        : worker.enqueue('publish', tenant.id, { ...job.payload, retryOf: job.id }, 'operator');
      store.audit(user.id, tenant.id, 'job.retried', { oldId: job.id, newId: fresh.id });
      return fresh;
    }
    if (job.kind === 'assign') {
      const queueOptions = { queueDeployment: true };
      const pub =
        job.payload.externalApp || find('publication', job.payload.publicationId, tenant.id);
      if (job.payload.inheritance) assignmentInheritance.guard(tenant, job.payload, queueOptions);
      else deployment.checkDirect(pub, job.payload.assignment, queueOptions);
      if (
        store
          .all('job', tenant.id)
          .some(
            (j) =>
              j.kind === 'assign' &&
              (job.payload.externalApp
                ? j.payload.externalApp?.appId === pub.appId
                : j.payload.publicationId === pub.id) &&
              ['queued', 'running'].includes(j.status),
          )
      )
        throw new Error('An assignment is already queued for this app');
      const payload = job.payload.inheritance
        ? await assignmentInheritance.retry(tenant, job, queueOptions)
        : job.payload;
      if (
        store
          .all('job', tenant.id)
          .some(
            (j) =>
              j.kind === 'assign' &&
              j.payload.publicationId === pub.id &&
              ['queued', 'running'].includes(j.status),
          )
      )
        throw Error('An assignment is already queued for this app');
      const fresh = worker.enqueue(
        'assign',
        tenant.id,
        { ...payload, retryOf: job.id },
        'operator',
      );
      store.audit(user.id, tenant.id, 'job.retried', { oldId: job.id, newId: fresh.id });
      return fresh;
    }
    if (job.kind === 'handover') {
      if (
        store
          .all('job', tenant.id)
          .some(
            (j) =>
              j.kind === 'handover' &&
              j.payload.publicationId === job.payload.publicationId &&
              ['queued', 'running'].includes(j.status),
          )
      )
        throw Error('A hand-over to this version is already queued.');
      const fresh = worker.enqueue(
        'handover',
        tenant.id,
        { ...job.payload, retryOf: job.id },
        'operator',
      );
      store.audit(user.id, tenant.id, 'job.retried', { oldId: job.id, newId: fresh.id });
      return fresh;
    }
    if (job.kind === 'retire') {
      if (job.payload.sweep)
        throw Error(
          'Catch-up assignment cleanup retries automatically after a fresh safety check.',
        );
      if (
        store
          .all('job', tenant.id)
          .some(
            (j) =>
              j.kind === 'retire' &&
              !j.payload.sweep &&
              j.payload.publicationId === job.payload.publicationId &&
              ['queued', 'running'].includes(j.status),
          )
      )
        throw Error('Removal of the previous version’s assignments is already queued.');
      const fresh = worker.enqueue(
        'retire',
        tenant.id,
        { ...job.payload, retryOf: job.id },
        'operator',
      );
      store.audit(user.id, tenant.id, 'job.retried', { oldId: job.id, newId: fresh.id });
      return fresh;
    }
    // An automatic build retry stays automatic, so its package follows the current publishing policy.
    const fresh = worker.queueDiscovery(
      tenant.id,
      job.payload.recipeId,
      job.kind === 'build'
        ? {
            buildAfterDiscovery: true,
            retryOf: job.id,
            ...(job.payload.forceBuild !== undefined ? { forceBuild: job.payload.forceBuild } : {}),
            ...(job.payload.automatic && !job.payload.campaignId ? { automatic: true } : {}),
          }
        : {
            retryOf: job.id,
            ...(job.payload.buildAfterDiscovery !== undefined
              ? { buildAfterDiscovery: job.payload.buildAfterDiscovery }
              : {}),
            ...(job.payload.forceBuild !== undefined ? { forceBuild: job.payload.forceBuild } : {}),
            ...(job.payload.rebuildRevision
              ? { rebuildRevision: job.payload.rebuildRevision }
              : {}),
            ...(job.payload.automatic && !job.payload.campaignId ? { automatic: true } : {}),
          },
      'operator',
    );
    store.audit(user.id, tenant.id, 'job.retried', { oldId: job.id, newId: fresh.id });
    return fresh;
  };
  scoped.post('/jobs/:id/retry', async (req, res) =>
    res
      .status(202)
      .json(await retryJob(req.tenant, req.user, find('job', req.params.id, req.tenant.id))),
  );
  function assertUploadDirectory(tenant, job) {
    assignmentControls.directory(tenant);
    const directory = uploadDirectory(job);
    if (directory && directory !== tenant.directoryId)
      throw Error('Reconnect the original customer directory before recovering this upload.');
  }
  async function reconcileUpload(req, appId) {
    const job = find('job', req.params.id, req.tenant.id);
    uuid.parse(appId);
    if (job.payload.replacement)
      throw Error('Continue this package update from Job history to verify its existing content.');
    if (!unresolvedUpload(job)) throw new Error('Only an unresolved upload can be reconciled');
    assertUploadDirectory(req.tenant, job);
    worker.assertInstallationContext('publish', req.tenant.id, job.payload);
    const remote = await graph.request(req.tenant, `/deviceAppManagement/mobileApps/${appId}`);
    if (!matchesPublication(remote.notes, job.payload.publicationKey) || !committedUpload(remote))
      throw new Error(
        'The selected app does not match this publication or has no committed content',
      );
    const build = find('build', job.payload.buildId, req.tenant.id);
    const updatesOnly =
      job.payload.updatesOnly ??
      store.get('publication', job.payload.publicationKey, req.tenant.id)?.updatesOnly;
    const publishedDetectionSha256 = await worker.publishedScripts(
      req.tenant,
      remote,
      build,
      !!updatesOnly,
      job.uploadedDetectionTransport || 'recover',
      job.payload.publicationKey,
    );
    assertUploadDirectory(req.tenant, job);
    baseLifecycleGuard(req.tenant.id, appId, job.payload.recipeId);
    const latest = find('job', job.id, req.tenant.id),
      old = store.get('publication', job.payload.publicationKey, req.tenant.id);
    if (!unresolvedUpload(latest)) throw Error('The job changed. Reload its current outcome.');
    worker.assertInstallationContext('publish', req.tenant.id, job.payload);
    assertCreatedContext(remote, buildContext(build));
    const publication = worker.recordCommittedUpload(
      req.tenant,
      latest,
      build,
      appId,
      remote.committedContentVersion,
      old,
      { linkedLate: true, publishedDetectionSha256 },
    );
    if (publication.obsoleteCopy) return publication;
    await worker.configurePublication(req.tenant, publication, build);
    return completeCommittedUpload(req, job, publication, 'publication.reconciled');
  }
  function completeCommittedUpload(req, job, publication, action) {
    const latest = find('job', job.id, req.tenant.id);
    if (!['failed', 'interrupted'].includes(latest.status))
      throw Error('The job changed. Reload its current outcome.');
    const followUps = worker.publicationFollowUps(req.tenant, latest, publication, 'operator');
    worker.recoverRetries(latest);
    store.put('job', {
      ...latest,
      status: 'succeeded',
      result: { appId: publication.appId, publicationId: publication.id, ...followUps },
      error: undefined,
      finishedAt: new Date(now()).toISOString(),
    });
    store.audit(req.user.id, req.tenant.id, action, { jobId: job.id, appId: publication.appId });
    return store.get('publication', publication.id, req.tenant.id);
  }
  scoped.post('/jobs/:id/reconcile', async (req, res) =>
    res.json(await reconcileUpload(req, uuid.parse(req.body.appId))),
  );
  scoped.post('/jobs/:id/find-upload', async (req, res) => {
    const job = find('job', req.params.id, req.tenant.id);
    if (!unresolvedUpload(job) || !job.payload.publicationKey) {
      if (
        job.kind === 'publish' &&
        job.result?.publicationId &&
        ['failed', 'interrupted'].includes(job.status)
      ) {
        assertUploadDirectory(req.tenant, job);
        const missing = await deployment.missingUpload(req.tenant, job);
        if (missing) throw Error(missingUploadMessage(missing));
        throw Error('This upload is already linked. Retry its configuration from the publication.');
      }
      throw Error('Only an unresolved upload can be located.');
    }
    assertUploadDirectory(req.tenant, job);
    worker.assertInstallationContext('publish', req.tenant.id, job.payload);
    const matches = await findUploadMatches(graph, req.tenant, job);
    if (!matches.length) {
      const missing = await deployment.missingUpload(req.tenant, job);
      if (missing) throw Error(missingUploadMessage(missing));
      assertUploadDirectory(req.tenant, job);
      const deadline = uploadVisibilityDeadline(job);
      if (now() < deadline) {
        worker.scheduleUploadReconciliation(job, deadline);
        const notBefore = new Date(deadline).toISOString();
        throw Object.assign(
          Error(
            `Checking Intune for this upload. If no matching app appears, FLYTIMP will settle it automatically after ${notBefore}.`,
          ),
          { status: 409, code: 'UPLOAD_RECONCILING', details: { notBefore } },
        );
      }
      worker.markUploadNotStarted(job);
    }
    if (matches.length !== 1)
      throw Error(
        matches.length
          ? 'More than one matching app was found. Review Intune before linking a specific app ID.'
          : 'No matching upload was found in Intune. Reload the job to see its retry status.',
      );
    res.json(await reconcileUpload(req, matches[0].id));
  });
  scoped.put('/rings', (req, res) => {
    const rings = parseRingRequest(req.body);
    if (rings.some((ring) => ring.intent !== 'required')) {
      const affected = new Set(
        store
          .all('subscription', req.tenant.id)
          .filter((sub) => usesAutomaticRings(sub) && !sub.rings)
          .map((sub) => sub.recipeId),
      ).size;
      if (affected)
        throw Error(
          `Automatic update rollouts need Required assignment rings. ${affected} ${affected === 1 ? 'application inherits' : 'applications inherit'} this customer template.`,
        );
    }
    store.audit(req.user.id, req.tenant.id, 'rings.configured', { rings });
    res.json(store.put('ringTemplate', { id: req.tenant.id, tenantId: req.tenant.id, rings }));
  });
  // An operator's configuration retry runs every configuration stage of the publication. It also
  // finishes a console resume of a handed-back Intune configuration operation.
  async function retryPublicationConfiguration(req, publication) {
    const build = publication.buildId && store.get('build', publication.buildId, req.tenant.id);
    if (!build)
      throw Object.assign(Error(missingBuildConfigurationMessage), {
        status: 409,
        code: 'PUBLICATION_BUILD_MISSING',
      });
    const configured = await worker.configurePublication(req.tenant, publication, build);
    // The upload that stopped at configuration is finished by this retry, including its assignment follow-ups.
    // A guided deployment then resumes at its assignment step; its own flow owns those targets.
    const job = store
      .all('job', req.tenant.id)
      .find(
        (j) =>
          j.kind === 'publish' &&
          !j.payload.replacement &&
          !j.payload.campaignId &&
          j.payload.publicationKey === publication.id &&
          (unresolvedUpload(j) || j.result?.publicationId === publication.id) &&
          ['failed', 'interrupted'].includes(j.status),
      );
    return job
      ? completeCommittedUpload(req, job, configured, 'publication.configuration.recovered')
      : configured;
  }
  intuneConfiguration.options.finishPublication = retryPublicationConfiguration;
  scoped.post('/publications/:id/configuration/retry', async (req, res) =>
    res.json(
      await retryPublicationConfiguration(req, find('publication', req.params.id, req.tenant.id)),
    ),
  );
  async function startRollout(
    tenant,
    id,
    rawRings,
    actor,
    beforeWrite = () => {},
    failureBreaker = true,
  ) {
    const pub = find('publication', id, tenant.id),
      rings = parseRingRequest(rawRings);
    assertPublicationInstallerVersion(store, pub);
    if (pub.configurationStatus && pub.configurationStatus !== 'completed')
      throw Error('Finish publication configuration before starting a rollout');
    deployment.assertLifecycleAvailable(tenant.id, pub.appId, pub.recipeId);
    await deployment.app(tenant, pub.appId);
    if (pub.updatesOnly && rings.some((r) => r.intent === 'available'))
      throw new Error(
        'Update-only applications require Required assignments. Use an install publication for Company Portal availability.',
      );
    if (
      store
        .all('job', tenant.id)
        .some(
          (j) =>
            j.kind === 'assign' &&
            j.payload.recipeId === pub.recipeId &&
            ['queued', 'running'].includes(j.status),
        )
    )
      throw new Error('Wait for the direct assignment job to finish before starting rings');
    if (
      store
        .all('rollout', tenant.id)
        .some((r) => r.recipeId === pub.recipeId && ['active', 'paused'].includes(r.status))
    )
      throw new Error('Finish or cancel the active rollout for this application first');
    await graph.validateGroups(
      tenant,
      rings.flatMap((r) => [...r.groupIds, ...r.excludeGroupIds]),
    );
    await assignmentControls.validate(tenant, rings);
    assertRolloutAssignmentTargets(
      await graph.list(tenant, `/deviceAppManagement/mobileApps/${pub.appId}/assignments`),
      rings,
    );
    assignmentControls.directory(tenant);
    beforeWrite();
    // Live validation yields; recheck profile serialization immediately before the durable write.
    assertPublicationInstallerVersion(store, find('publication', pub.id, tenant.id));
    deployment.assertLifecycleAvailable(tenant.id, pub.appId, pub.recipeId);
    if (
      store
        .all('job', tenant.id)
        .some(
          (j) =>
            j.kind === 'assign' &&
            j.payload.recipeId === pub.recipeId &&
            ['queued', 'running'].includes(j.status),
        )
    )
      throw new Error('Wait for the direct assignment job to finish before starting rings');
    if (
      store
        .all('rollout', tenant.id)
        .some((r) => r.recipeId === pub.recipeId && ['active', 'paused'].includes(r.status))
    )
      throw new Error('Finish or cancel the active rollout for this deployment profile first');
    const rollout = store.put('rollout', {
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      writePolicy: null,
      recipeId: pub.recipeId,
      publicationId: pub.id,
      appId: pub.appId,
      version: pub.version,
      status: 'active',
      failureBreaker,
      reportTimes: newReportReading(store, tenant, pub.appId),
      createdAt: new Date(now()).toISOString(),
      ...(failureBreaker ? healthGates.newStageCheck(tenant) : {}),
      rings: rings.map((r) => ({ ...r, status: 'pending' })),
    });
    const warnings = await profileWarnings(store, tenant, pub.recipeId, rings, graph);
    store.audit(actor, tenant.id, 'rollout.started', { rolloutId: rollout.id, warnings });
    return { ...publicRollout(rollout), warnings };
  }
  scoped.post('/publications/:id/rollouts', async (req, res) => {
    res
      .status(201)
      .json(
        await startRollout(
          req.tenant,
          req.params.id,
          req.body.rings,
          req.user.id,
          undefined,
          z.boolean().default(true).parse(req.body.failureBreaker),
        ),
      );
  });
  // `decision` is the reviewed answer to a stopped update: the stages it saw and its audit entry.
  function changeRollout(tenant, id, requestAction, body, actor, decision = undefined) {
    let rollout = find('rollout', id, tenant.id);
    const action = z.enum(['pause', 'resume', 'cancel', 'approve']).parse(requestAction);
    if (!decision) assertNoStop(store, tenant, rollout, action);
    let waitingFor;
    if (['resume', 'approve'].includes(action)) {
      assertPublicationInstallerVersion(
        store,
        rollout.publicationId && store.get('publication', rollout.publicationId, tenant.id),
      );
      // The rollout keeps its own place in line. Work that holds it back makes it wait, with the
      // standard clock and a visible reason, instead of refusing the operator's decision.
      try {
        checkDeploymentLifecycle(tenant.id, rollout.appId, rollout.recipeId, undefined, {
          requester: rolloutLifecycleOrder(store, rollout),
        });
      } catch (error) {
        if (!isLifecycleConflict(error)) throw error;
        waitingFor = error;
      }
    }
    if (['completed', 'cancelled'].includes(rollout.status))
      throw new Error('This rollout has finished');
    if (action === 'approve') {
      const index = z.number().int().min(0).max(9).parse(body.index);
      if (!rollout.rings[index] || rollout.rings[index].status === 'assigned')
        throw new Error('This ring cannot be approved');
      if (index > 0 && rollout.rings[index - 1].status !== 'assigned')
        throw new Error('Approve only after the previous ring has been assigned and reviewed');
      rollout.rings[index].approvedAt = new Date(now()).toISOString();
      rollout.rings[index].approvedBy = actor;
    } else {
      rollout.status = { pause: 'paused', resume: 'active', cancel: 'cancelled' }[action];
      if (decision?.rings) rollout.rings = decision.rings;
      if (action === 'resume') {
        rollout = resumeRingBreaker(rollout);
        rollout.rings = rollout.rings.map((r) =>
          r.status === 'error' ? { ...r, status: 'pending', error: undefined } : r,
        );
      }
    }
    // A wait belongs to a ring that is due now. Pause and cancel end it; a resume starts a new one.
    const at = now();
    const due = rollout.status === 'active' ? nextRing(rollout, at) : null;
    if (action !== 'approve' || !waitingFor || due === null) rollout.lifecycleWait = undefined;
    if (waitingFor && due !== null) {
      rollout.lifecycleWait = lifecycleWait(
        waitingFor,
        rollout.lifecycleWait,
        at,
        store,
        tenant.id,
      );
      rollout.deliveryRetry = {
        index: due,
        attempts: 0,
        notBefore: new Date(at + 60_000).toISOString(),
        code: waitingFor.code,
        error: String(waitingFor.message || '').slice(0, 1000),
      };
    }
    store.transaction(() => {
      store.put('rollout', rollout);
      store.audit(actor, tenant.id, `rollout.${action}`, {
        rolloutId: rollout.id,
        index: body.index,
        ...decision?.audit,
      });
    });
    return shownRollout(rollout, tenant.directoryId);
  }
  scoped.post('/rollouts/:id/:action', (req, res) =>
    res.json(changeRollout(req.tenant, req.params.id, req.params.action, req.body, req.user.id)),
  );
  function campaignForAutomation(guard) {
    const original = worker.mspManagement;
    // Keep the guard private to this request, including the service's pre-commit recheck.
    const scopedManagement = /** @type {typeof original} */ (Object.create(original));
    scopedManagement.assertCampaignDestinations = (targets, input) => {
      guard();
      return original.assertCampaignDestinations(targets, input);
    };
    return scopedManagement;
  }
  const campaignTargetSummary = (target) => ({
    id: target.id,
    recipeId: target.recipeId,
    name: target.recipe?.name,
    ready: !target.skip && !target.errors?.length,
  });
  async function previewAutomationCampaign(tenant, input, actor, guard) {
    const plan = await campaignForAutomation(guard).preview(
      { ...input, tenantIds: [tenant.id] },
      actor,
    );
    guard();
    return {
      id: plan.id,
      revision: plan.revision,
      expiresAt: plan.expiresAt,
      name: plan.appSetName,
      stage: plan.input.stage,
      targets: plan.targets.map(campaignTargetSummary),
    };
  }
  function automationOperationRevision(tenant, kind, id, body, actor) {
    const result = (value, name, preview = undefined) => ({
      revision: automationRevision(value),
      name,
      preview,
    });
    if (kind === 'builds') {
      const recipe = find('recipe', id, tenant.id),
        release = currentRecipeRelease(tenant, recipe);
      return result([recipe, release, effectiveSettings(tenant, recipe)], recipe.name, {
        version: release?.version || null,
        discoversRelease: !release,
      });
    }
    if (kind === 'publishes') {
      const build = find('build', id, tenant.id),
        recipe = store.get('recipe', build.recipeId, tenant.id);
      return result(
        [
          build,
          recipe,
          tenant.settings,
          body.overrideId && store.get('validationOverride', body.overrideId, tenant.id),
        ],
        build.recipe?.name,
        { version: build.release?.version },
      );
    }
    if (kind === 'rings') {
      const target = find(body.action === 'start' ? 'publication' : 'rollout', id, tenant.id);
      const publication =
        body.action === 'start'
          ? target
          : target.publicationId && store.get('publication', target.publicationId, tenant.id);
      if (
        [target.directoryId, target.healthDirectoryId, publication?.directoryId].some(
          (directoryId) => directoryId && directoryId !== tenant.directoryId,
        )
      )
        throw Object.assign(Error('Rollout resource not found in the current customer directory'), {
          status: 404,
        });
      assertNoStop(store, tenant, target, body.action);
      return result(
        [target, publication, tenant.settings],
        target.recipeId && store.get('recipe', target.recipeId, tenant.id)?.name,
        {
          version: target.version,
          status: target.status,
          ...(target.rings
            ? {
                rings: target.rings.map(({ name, status, approvedAt }) => ({
                  name,
                  status,
                  approvedAt,
                })),
              }
            : {}),
        },
      );
    }
    const plan = store.get('campaignPlan', id);
    if (
      !plan ||
      plan.actor !== actor ||
      plan.input?.tenantIds?.length !== 1 ||
      plan.input.tenantIds[0] !== tenant.id
    )
      throw Object.assign(Error('Campaign preview not found in this customer'), { status: 404 });
    if (plan.revision !== body.revision || new Set(body.targetIds).size !== body.targetIds.length)
      throw Object.assign(Error('Campaign preview revision or selected targets changed'), {
        status: 409,
      });
    const targets = body.targetIds.map((targetId) =>
      plan.targets.find(
        (target) =>
          target.id === targetId &&
          target.tenantId === tenant.id &&
          (target.directoryId || null) === (tenant.directoryId || null),
      ),
    );
    if (targets.some((target) => !target || target.skip || target.errors?.length))
      throw Object.assign(Error('Select only ready targets in this customer'), { status: 404 });
    return result([plan.revision, store.get('appSet', plan.appSetId)?.revision], plan.appSetName, {
      stage: plan.input.stage,
      updatesOnly: plan.input.updatesOnly,
      targets: targets.map(campaignTargetSummary),
    });
  }
  async function executeAutomationOperation(tenant, plan, guard) {
    const { operation, resourceId, request, approvedBy } = plan;
    if (operation === 'builds') {
      const job = queueProfileBuild(tenant, resourceId, approvedBy);
      return { id: job.id, status: job.status, kind: job.kind };
    }
    if (operation === 'publishes') {
      const result = await publishBuild(tenant, resourceId, request, approvedBy, guard);
      if (result.status === 409) throw Object.assign(Error(result.body.error), { status: 409 });
      return {
        id: result.body.id,
        status: result.status === 202 ? result.body.status : 'reused',
        kind: 'publish',
      };
    }
    if (operation === 'rings') {
      const result =
        request.action === 'start'
          ? await startRollout(tenant, resourceId, request.rings, approvedBy, guard)
          : changeRollout(tenant, resourceId, request.action, request, approvedBy);
      return { id: result.id, status: result.status };
    }
    const result = await campaignForAutomation(guard).commit(
      { ...request, planId: resourceId, operationKey: plan.id },
      plan.actor,
    );
    return { id: result.id, status: result.status };
  }
  scoped.get('/publications/:id/report', async (req, res) => {
    const p = find('publication', req.params.id, req.tenant.id);
    res.json(
      await graph.request(
        req.tenant,
        `https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/${p.appId}/installSummary`,
      ),
    );
  });
  // Keep the served bytes identical to the release manifest. Every static URL
  // revalidates against its content, including assets referenced from CSS.
  const publicValidators = new Map();
  app.use(
    express.static(options.publicDir ?? join(root, 'public'), {
      index: 'index.html',
      cacheControl: false,
      etag: false,
      lastModified: false,
      setHeaders(res, path, stat) {
        if (!res.hasHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-cache');
        const identity = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        let validator = publicValidators.get(path);
        if (validator?.identity !== identity) {
          try {
            const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
            validator = { identity, etag: `"${digest}"` };
            publicValidators.set(path, validator);
          } catch {
            // Let Express handle files that disappear or become unreadable while serving.
            publicValidators.delete(path);
            return;
          }
        }
        res.setHeader('ETag', validator.etag);
      },
    }),
  );
  /** @type {import('express').ErrorRequestHandler} */
  const reportError = (error, req, res, _next) => {
    if (error.syscall !== undefined || typeof error.errno === 'number') {
      console.error(error);
      const status =
        [error.status, error.statusCode].find(
          (value) => Number.isInteger(value) && value >= 400 && value < 500,
        ) || (error.code === 'ENOENT' ? 404 : 500);
      return res.status(status).json({
        error: status === 404 || error.code === 'ENOENT' ? 'Not found' : 'Request failed',
      });
    }
    const { status, statusCode, type } = error;
    if (
      ![status, statusCode].some(
        (value) => Number.isInteger(value) && value >= 400 && value < 500,
      ) &&
      (error instanceof TypeError ||
        error instanceof ReferenceError ||
        error instanceof RangeError ||
        error instanceof EvalError ||
        error instanceof URIError ||
        (error instanceof SyntaxError && type !== 'entity.parse.failed')) &&
      !hasTransportCause(error)
    ) {
      const reference = randomBytes(4).toString('hex');
      // Error messages can contain request values. Keep the type and stack frames only.
      const heading = Error.prototype.toString.call(error),
        frames = error.stack?.startsWith(heading) ? error.stack.slice(heading.length) : '';
      console.error('Console internal error', {
        reference,
        method: req.method,
        route: req.route?.path || '(unmatched route)',
        customerId: req.tenant?.id,
        stack: error.constructor.name + frames,
      });
      return res.status(500).json({
        error: `The console hit an internal error. Reference ${reference}.`,
        reference,
      });
    }
    // Read before the type check narrows the error: every source failure subclass carries its class.
    const { class: failureClass } = error;
    res.status(error.status || 400).json({
      error:
        error instanceof z.ZodError
          ? error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
          : error.message || 'Request failed',
      details: boundedErrorDetails(error.details),
      ...(typeof error.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code)
        ? { code: error.code }
        : {}),
      ...(error instanceof SourceFailureError && typeof failureClass === 'string'
        ? { failureClass }
        : {}),
      ...(error.code === 'USER_INSTALLATIONS_DISABLED' && Array.isArray(error.deniedDestinations)
        ? { deniedDestinations: error.deniedDestinations }
        : {}),
    });
  };
  app.use(reportError);
  // Route registration attaches several services. Validate only the composed app,
  // before recovery, timers or HTTP admission can start.
  try {
    worker.assertRuntimeServices();
  } catch (error) {
    if (!options.store) store.close();
    throw error;
  }
  return {
    profileDependencies,
    maintenance,
    platformUpdates,
    github,
    vendor,
    desiredConfiguration,
    automationApi,
    automationIdentities,
    customerReports,
    app,
    store,
    worker,
    dataDir,
    troubleshooting,
    updateHealth,
    updateHealthFixes,
    contentRefresh,
    contentRefreshRevisions,
    contentRefreshPolicy,
    remediations,
    healthGates,
    assignmentControls,
    customSources,
    intuneConfiguration,
    catalogue,
    authentication,
    storage,
    removal,
    readiness,
    vmValidation,
    softwareDiscovery,
    deviceReporting,
    transitions,
    retentionRecovery,
    cleanupHistory,
    notifications,
    consoleCertificate,
  };
}
/** @param {import('node:http').Server | import('node:https').Server} server */
export function startServerRuntime(
  server,
  {
    worker,
    store,
    platformUpdates,
    workerEnabled = true,
    shutdownTimeoutMs = 10000,
    exit = (code) => process.exit(code),
  },
) {
  const ticks = new Set();
  const tick = () => {
    const pending = worker.tick().catch((error) => console.error('Worker:', error.message));
    ticks.add(pending);
    void pending.then(() => ticks.delete(pending));
  };
  const workerTimer = workerEnabled ? setInterval(tick, 10000).unref() : null;
  const grantTimer = setInterval(() => platformUpdates.refreshMonitorGrants(), 60000).unref();
  let stopping = false,
    finished = false,
    deadline;
  const finish = (code) => {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    if (code) server.closeAllConnections();
    try {
      store.close();
    } catch (error) {
      console.error('Closing the store:', error.message);
      code = 1;
    }
    exit(code);
  };
  function shutdown() {
    if (stopping) return finish(1);
    stopping = true;
    const requests = new Promise((resolve) => server.close(resolve));
    clearInterval(workerTimer);
    clearInterval(grantTimer);
    worker.stop();
    deadline = setTimeout(() => {
      console.error('Shutdown deadline expired while waiting for active work.');
      finish(1);
    }, shutdownTimeoutMs);
    const work = Promise.all(ticks).then(() => {
      if (!finished) return worker.waitForBackground();
    });
    void Promise.all([requests, work]).then(
      () => finish(0),
      (error) => {
        console.error('Shutdown:', error.message);
        finish(1);
      },
    );
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (workerEnabled) tick();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // Legacy startup tasks inherit Task Scheduler's background default. This process
  // serves interactive HTTP requests and launches deadline-bound packaging helpers.
  if (process.platform === 'win32' && getPriority() > osConstants.priority.PRIORITY_NORMAL)
    setPriority(osConstants.priority.PRIORITY_NORMAL);
  const { app, worker, store, platformUpdates, removal, consoleCertificate } = createApplication();
  const config = consoleCertificate.start();
  const port = Number(process.env.PORT || config.port || 5173),
    host = process.env.HOST || config.host || '127.0.0.1';
  if (host !== '127.0.0.1' && host !== 'localhost' && !config.pfx)
    throw new Error('Network access requires TLS. Run Install-Platform.ps1.');
  const server = config.material
    ? https.createServer(config.material, app)
    : http.createServer(app);
  applyServerLimits(server);
  server.listen(port, host, () => {
    console.log(`FLYTIMP listening on ${config.material ? 'https' : 'http'}://${host}:${port}`);
    if (config.material)
      consoleCertificate
        .attach(server)
        .catch((error) => console.error('Checking the console certificate:', error.message));
  });
  removal.recoverInterrupted();
  worker.recover();
  worker.vmValidation.recover();
  worker.deviceReporting.recover();
  startServerRuntime(server, {
    worker,
    store,
    platformUpdates,
    workerEnabled: !process.env.FACTORY_DISABLE_WORKER,
  });
}
