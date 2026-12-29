import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { uuid } from './domain.js';
import { classifyFailure, failureCatalogue } from './update-failure-classes.js';
import { deviceWaitReason } from './remediation-evidence.js';
import { normalizeMarkerVersion, updateMarkerId } from './reuse.js';
import { updateHealthEvidenceStale } from './update-health.js';

const fail = (message, status = 400) => {
  throw Object.assign(Error(message), { status });
};
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = (tenantId, appId) => JSON.stringify([tenantId, appId]);
const beta = 'https://graph.microsoft.com/beta/deviceAppManagement/mobileApps';
const sourceDocs = {
  detection:
    'https://learn.microsoft.com/en-us/intune/intune-service/apps/apps-win32-add#step-4-detection-rules',
  diagnostics:
    'https://learn.microsoft.com/en-us/troubleshoot/mem/intune/app-management/troubleshoot-win32-app-install',
  assignments:
    'https://learn.microsoft.com/en-us/intune/app-management/deployment/configure-assignment-scope',
  msi: 'https://learn.microsoft.com/en-us/windows/win32/msi/error-codes',
};
const stamp = z.string().datetime({ offset: true });
const sha = z
  .string()
  .regex(/^[a-f\d]{64}$/i)
  .transform((v) => v.toLowerCase());
// Deliberately excludes raw logs, paths, registry values, commands and arbitrary files.
// Unknown properties are removed before preview, storage and hashing.
const observation = z.object({
  kind: z.enum(['detection', 'requirement', 'installer', 'dependency']),
  observedAt: stamp,
  result: z.enum(['passed', 'failed', 'unknown']),
  source: z.enum(['ime-log', 'psadt-log', 'installer-log', 'lab-validation']),
  errorHex: z
    .string()
    .regex(/^0x[\da-f]{8}$/i)
    .optional(),
  exitCode: z.number().int().min(-2147483648).max(4294967295).optional(),
  version: z
    .string()
    .regex(/^[\dA-Za-z][\dA-Za-z.+_-]{0,99}$/)
    .optional(),
  artifactSha256: sha.optional(),
});
const bundleSchema = z.object({
  schemaVersion: z.literal(1),
  requestId: uuid,
  appId: uuid,
  deviceId: z.string().min(1).max(250),
  collectedAt: stamp,
  observations: z.array(observation).min(1).max(100),
});
const validTime = (s, now, age) =>
  Number.isFinite(Date.parse(s)) && Date.parse(s) <= now + 300000 && now - Date.parse(s) <= age;
const err = (e) => ({
  status: Number(e.status) || null,
  message: 'Configuration evidence unavailable; review the connection and permissions.',
});

export class Troubleshooting {
  constructor(
    store,
    { deviceReporting, graph, deployment, softwareDiscovery },
    { now = store.now, staleAfterMs = 86400000 } = {},
  ) {
    this.store = store;
    this.deviceReporting = deviceReporting;
    this.graph = graph;
    this.deployment = deployment;
    this.softwareDiscovery = softwareDiscovery;
    this.now = now;
    this.staleAfterMs = staleAfterMs;
    this.pending = new Map();
  }
  directory(tenant) {
    if (
      !tenant.directoryId ||
      this.store.get('tenant', tenant.id)?.directoryId !== tenant.directoryId
    )
      fail('Customer directory changed; reload the investigation', 409);
  }
  current(record, tenant) {
    return record?.directoryId === tenant.directoryId;
  }
  scopedRows(kind, tenant) {
    return this.store.all(kind, tenant.id).filter((r) => this.current(r, tenant));
  }
  subject(tenant, appId, deviceId) {
    this.directory(tenant);
    uuid.parse(appId);
    if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 250)
      fail('Invalid device identity');
    const report = this.deviceReporting.detail(tenant.id, appId);
    if (
      !report.devices.rows.some((r) => r.deviceId === deviceId) &&
      !this.deviceReporting
        .history(tenant.id, appId)
        .some((h) => h.devices.rows.some((r) => r.deviceId === deviceId))
    )
      fail('Device observation not found in this customer and application', 404);
    return report;
  }
  async inspect(tenant, appId, deviceId, actor) {
    this.subject(tenant, appId, deviceId);
    const lock = key(tenant.id, appId);
    if (this.pending.has(lock)) fail('Configuration inspection is already running', 409);
    this.pending.set(lock, true);
    try {
      const settled = await Promise.allSettled([
        this.graph.request(tenant, `${beta}/${appId}`),
        this.deployment.dependencies(tenant, appId),
        this.graph.list(
          tenant,
          `https://graph.microsoft.com/v1.0/deviceAppManagement/mobileApps/${appId}/assignments`,
        ),
      ]);
      this.directory(tenant);
      const [app, dependencies, assignments] = settled.map((r) =>
          r.status === 'fulfilled' ? { value: r.value } : { error: err(r.reason) },
        ),
        a = app.value;
      const configuration = {
        id: lock,
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        appId,
        collectedAt: new Date(this.now()).toISOString(),
        app: a
          ? {
              id: a.id,
              version: a.displayVersion,
              publishingState: a.publishingState,
              committedContentVersion: a.committedContentVersion,
              allowedArchitectures: a.allowedArchitectures,
              applicableArchitectures: a.applicableArchitectures,
              minimumSupportedWindowsRelease: a.minimumSupportedWindowsRelease,
              requirementCount: (a.requirementRules || []).length,
              detectionCount: (a.detectionRules || []).length,
              configurationHash: digest({
                detection: a.detectionRules,
                requirement: a.requirementRules,
                content: a.committedContentVersion,
              }),
            }
          : null,
        appError: app.error || null,
        dependencies: dependencies.value || null,
        dependencyError: dependencies.error || null,
        assignments: assignments.value
          ? {
              rows: assignments.value.map((a) => ({
                id: a.id,
                intent: a.intent,
                target: a.target,
              })),
              complete: true,
            }
          : null,
        assignmentError: assignments.error || null,
      };
      this.store.put('troubleshootingConfiguration', configuration);
      this.store.audit(actor, tenant.id, 'troubleshooting.configuration.inspected', {
        appId,
        deviceId,
        complete: settled.every((r) => r.status === 'fulfilled'),
      });
      return this.investigate(tenant, appId, deviceId);
    } finally {
      this.pending.delete(lock);
    }
  }
  investigate(tenant, appId, deviceId) {
    const report = this.subject(tenant, appId, deviceId),
      now = this.now(),
      generatedAt = new Date(now).toISOString(),
      evidence = [],
      findings = [];
    const add = (kind, recordId, at, data) => {
      const id = 'e' + (evidence.length + 1);
      evidence.push({
        id,
        kind,
        recordId: recordId || null,
        at: at || null,
        freshness: validTime(at, now, this.staleAfterMs) ? 'fresh' : 'stale-or-unknown',
        data,
      });
      return id;
    };
    const conclude = (code, level, title, explanation, refs, nextStep, effect, documentation) =>
      findings.push({
        code,
        level,
        title,
        explanation,
        evidence: refs,
        nextStep,
        effect,
        documentation,
      });
    const coverage = add('report-collection', report.id, report.collectedAt, {
      complete: report.complete || false,
      deviceComplete: report.devices.complete,
      appStatus: report.appStatus || 'not-collected',
      appError: report.appError || null,
      source: report.source,
      requiredVersion: report.requiredVersion,
    });
    const rows = report.devices.rows.filter((r) => r.deviceId === deviceId),
      refs = rows.map((r) =>
        add('device-report', r.id || r.subjectKey, r.reportedAt, {
          state: r.state,
          reportedVersion: r.reportedVersion,
          requiredVersion: r.requiredVersion,
          errorHex: r.errorHex,
          userId: r.userId,
          conflicting: !!r.conflicting,
          collectedAt: r.collectedAt,
        }),
      );
    const conflicting =
      rows.some((r) => r.conflicting) ||
      new Set(rows.map((r) => JSON.stringify([r.state, r.reportedVersion, r.errorHex]))).size > 1;
    const usable =
      rows.length > 0 &&
      !conflicting &&
      rows.every((r) => validTime(r.reportedAt, now, this.staleAfterMs)) &&
      validTime(report.collectedAt, now, this.staleAfterMs);
    if (!rows.length)
      conclude(
        'missing-device',
        'unavailable',
        'No current device observation',
        'The device appeared in history but is absent from the latest collection. Absence does not establish installation, uninstall or deletion.',
        [coverage],
        'Collect a new app report and inspect this device in Intune.',
        'A new observation can establish its reported status.',
      );
    if (!usable && rows.length)
      conclude(
        'report-uncertain',
        'unavailable',
        conflicting ? 'Device observations conflict' : 'Device evidence is stale or undated',
        'These observations cannot establish the device’s current deployment outcome.',
        [coverage, ...refs],
        'Collect a new device report; compare its timestamp with endpoint logs.',
        'Fresh, consistent evidence can resolve the reported outcome.',
      );
    if (rows.some((r) => r.state === 'installed'))
      conclude(
        'installed-observed',
        usable ? 'confirmed' : 'hypothesis',
        'Intune reports an installed outcome',
        'This confirms only the reported outcome at the observation time. It does not inspect files, processes or the current endpoint.',
        refs,
        'Compare the reported version with the intended publication and refresh if needed.',
        'Establish whether the reported app object is the version being investigated.',
      );
    if (
      rows.some(
        (r) =>
          r.reportedVersion &&
          report.requiredVersion &&
          r.reportedVersion !== report.requiredVersion,
      )
    )
      conclude(
        'version-difference',
        usable ? 'confirmed' : 'hypothesis',
        'The reported version differs from the target',
        'The version strings differ in the collected app report. This comparison does not order vendor versions or prove the installed version is older.',
        [coverage, ...refs],
        'Verify the intended app object, vendor version ordering and an app-specific endpoint version observation.',
        'Establish whether this device still needs the selected update.',
      );
    const publication = this.store
      .appRecords('publication', tenant.id, appId)
      .find(
        (p) =>
          p.appId === appId &&
          !p.deletedAt &&
          (!p.directoryId || p.directoryId === tenant.directoryId),
      );
    const build = publication?.buildId && this.store.get('build', publication.buildId, tenant.id);
    const resilient = build?.updateResilience === true || build?.updateResilience?.enabled === true;
    for (const hex of new Set(
      rows.map((r) => r.errorHex?.toUpperCase()).filter((v) => v && v !== '0X00000000'),
    )) {
      const matching = rows
          .map((r, i) => (r.errorHex?.toUpperCase() === hex ? refs[i] : null))
          .filter(Boolean),
        detection = hex === '0X87D1041C',
        msi = hex === '0X80070643';
      const classification = classifyFailure({ errorHex: hex, facts: { resilient } });
      const classRef = add('failure-class', null, report.collectedAt, classification);
      conclude(
        'error-' + hex,
        usable ? 'confirmed' : 'hypothesis',
        `Reported error ${hex.replace('0X', '0x')}`,
        detection
          ? 'Intune reported that post-install detection did not find the app. This does not establish why detection failed.'
          : classification.explanation ||
              (msi
                ? 'The installer reported a fatal installation error. The code alone does not identify its underlying cause.'
                : 'No verified explanation is mapped to this code. Its raw value is preserved; no remedy is inferred.'),
        [...matching, classRef],
        detection
          ? 'Compare the published detector with the app-specific IME and PSADT logs for the same attempt.'
          : 'Review the app-specific IME and installer logs for the same attempt.',
        'Identify the failing check before changing or retrying deployment.',
        detection ? sourceDocs.detection : msi ? sourceDocs.msi : sourceDocs.diagnostics,
      );
      if (detection)
        conclude(
          'detection-mismatch',
          'hypothesis',
          'Detection may differ from the installed application',
          'A successful installer exit and failed detection can result from a mismatched rule, context or timing; actual endpoint evidence is required.',
          matching,
          'Reproduce detection for the exact package in a designated lab and compare its output with installed version evidence.',
          'A validated detector correction can allow Intune to recognize the installation.',
          sourceDocs.detection,
        );
    }
    const recipe =
      build?.recipe ||
      (publication?.recipeId && this.store.get('recipe', publication.recipeId, tenant.id));
    const markerId = recipe && updateMarkerId(recipe);
    const version = report.requiredVersion || publication?.version;
    const markerVersion = normalizeMarkerVersion(version);
    const remediation =
      markerId &&
      version &&
      this.store.get('remediationEvidence', tenant.id + ':' + deviceId, tenant.id);
    let markerRef;
    let waitRef;
    let markerClass;
    let waitReason;
    if (remediation && this.current(remediation, tenant)) {
      const observedAt = remediation.markersAt || remediation.lastStateUpdateAt;
      if (validTime(observedAt, now, this.staleAfterMs))
        waitReason = deviceWaitReason(remediation, markerId, markerVersion, now, this.staleAfterMs);
      if (waitReason)
        waitRef = add('remediation-marker', remediation.id, observedAt, {
          state: 'waiting',
          version,
          waitReason,
        });
      const marker = remediation.markers?.find(
        (m) => m.markerId?.toLowerCase() === markerId && m.version === markerVersion,
      );
      if (marker) {
        const { state, phase, version, attempts, exitCode, lastAttemptAt, lastSuccessAt } = marker;
        markerClass = classifyFailure({ errorCode: exitCode, facts: { resilient } });
        markerRef = add('remediation-marker', remediation.id, observedAt, {
          state,
          phase,
          version,
          attempts,
          exitCode,
          lastAttemptAt,
          lastSuccessAt,
          classification: markerClass,
        });
        conclude(
          'package-marker',
          validTime(observedAt, now, this.staleAfterMs) ? 'confirmed' : 'hypothesis',
          'Device script reported a package outcome',
          markerClass.explanation ||
            'The device script recorded a marker for the selected package version.',
          [markerRef],
          'Compare the marker with the package and Intune logs for the same attempt.',
          'Establish which stage the package reached and what the device observed.',
        );
      }
    }
    const waiting = this.store.get('updateHealthWaiting', key(tenant.id, appId), tenant.id);
    const waitingDevice =
      waiting &&
      this.current(waiting, tenant) &&
      waiting.version === version &&
      waiting.devices?.find((row) => row.deviceId === deviceId);
    if (waitingDevice || rows.some(isWaiting)) {
      const at = waitingDevice ? waiting.evidenceAt : report.collectedAt;
      const reason =
        waitReason ||
        (markerClass?.class === 'waiting' &&
        evidence.find((row) => row.id === markerRef)?.freshness === 'fresh'
          ? markerClass.explanation
          : null);
      const ref = add('update-waiting', waitingDevice ? waiting.id : report.id, at, {
        since: waitingDevice?.since || null,
        version,
        reason,
      });
      conclude(
        'update-waiting',
        usable && rows.every(isWaiting) ? 'confirmed' : 'hypothesis',
        'Update is waiting on this device',
        reason ||
          'An application can be open or a protective condition can defer the update. The exact reason is recorded in the package log.',
        [ref, ...refs, ...(waitRef ? [waitRef] : reason && markerRef ? [markerRef] : [])],
        'Review the package log and running-application settings for this deployment.',
        'Identify the protective condition before changing how the update retries.',
      );
    }
    if (rows.some((r) => r.noSignedInUser)) {
      const { title, meaning } = failureCatalogue.classes['no-signed-in-user'];
      conclude(
        'no-signed-in-user',
        usable && report.devices.complete ? 'confirmed' : 'hypothesis',
        title,
        meaning,
        refs,
        'Sign in to Windows with a work account and review the next device report.',
        'Intune can evaluate the app for the signed-in user.',
      );
    } else if (rows.some((r) => r.state === 'notApplicable')) {
      const reach = this.store
        .all('updateHealthIssue', tenant.id)
        .find(
          (issue) =>
            issue.appId === appId &&
            issue.directoryId === tenant.directoryId &&
            issue.class === 'reaches-no-device' &&
            issue.version === version &&
            issue.evidenceAt === report.collectedAt &&
            issue.status !== 'resolved' &&
            !updateHealthEvidenceStale(issue, now) &&
            issue.sampleDevices?.includes(deviceId),
        );
      conclude(
        'not-applicable',
        reach ? 'hypothesis' : usable ? 'confirmed' : 'hypothesis',
        reach
          ? failureCatalogue.classes['reaches-no-device'].title
          : 'Intune reports not applicable',
        reach?.classification?.explanation ||
          'The report does not identify which architecture, OS or custom requirement excluded the device.',
        refs,
        reach?.profileRemedy ||
          'Collect the requirement evaluation for this app on the designated device.',
        'Identify the failed requirement before changing eligibility.',
      );
    }
    const users = (report.users?.independent ? report.users.rows : []).filter((u) =>
      rows.some((r) => r.userId && r.userId === u.userId),
    );
    for (const u of users) {
      const ref = add('independent-user-report', u.id, report.collectedAt, {
        counts: u.counts,
        reportedAt: null,
        independent: true,
      });
      conclude(
        'user-scope-' + u.id,
        'unavailable',
        'User and device reports have different scope',
        'The independent user export aggregates devices and has no observation timestamp. Its totals cannot prove or contradict this device’s current result.',
        [ref, ...refs],
        'Review the device/user pair history and independently refresh both exports.',
        'Separate differences in reporting scope from a failed installation.',
      );
    }
    const cached = this.store.get('troubleshootingConfiguration', key(tenant.id, appId), tenant.id),
      config = this.current(cached, tenant) ? cached : null;
    const configRef = add(
      'configuration-inspection',
      config?.id,
      config?.collectedAt,
      config
        ? {
            app: config.app,
            appError: config.appError,
            dependencyError: config.dependencyError,
            assignmentError: config.assignmentError,
          }
        : { available: false },
    );
    if (!config || config.appError || config.dependencyError || config.assignmentError)
      conclude(
        'configuration-unavailable',
        'unavailable',
        'Some configuration evidence is unavailable',
        'A missing configuration read is not proof that assignments, dependencies or requirements are absent.',
        [configRef],
        'Use Refresh Intune configuration and resolve any denied read permission.',
        'Current configuration evidence makes targeting and dependencies reviewable.',
      );
    if (
      config &&
      [config.appError, config.dependencyError, config.assignmentError].some((e) =>
        [401, 403].includes(e?.status),
      )
    )
      conclude(
        'configuration-permission',
        'confirmed',
        'A configuration read was denied',
        'The inspection received an authentication or authorization error. It cannot establish whether the underlying configuration is present.',
        [configRef],
        'Review the customer connection, application permissions and admin consent; then retry the read.',
        'Restore evidence collection without changing app targeting.',
      );
    if (config?.app?.publishingState && config.app.publishingState !== 'published')
      conclude(
        'content-not-ready',
        validTime(config.collectedAt, now, this.staleAfterMs) ? 'confirmed' : 'hypothesis',
        'Intune content is not published',
        'The app was not in the published state when configuration was inspected.',
        [configRef],
        'Review the publication job and upload reconciliation before retrying publication.',
        'Reconcile content readiness before expecting a new installation attempt.',
      );
    if (config && !validTime(config.collectedAt, now, this.staleAfterMs))
      conclude(
        'configuration-stale',
        'unavailable',
        'Configuration snapshot is stale',
        'Intune configuration may have changed after this snapshot.',
        [configRef],
        'Refresh Intune configuration.',
        'Avoid diagnosing against old rules or assignments.',
      );
    const assignments = config?.assignments || report.assignments || { rows: [], complete: false },
      at = config?.assignments ? config.collectedAt : report.collectedAt,
      assignmentRef = add(
        'assignments',
        config?.assignments ? config.id : report.id,
        at,
        assignments,
      );
    if (assignments.complete && !assignments.rows.length)
      conclude(
        'no-assignment',
        validTime(at, now, this.staleAfterMs) ? 'confirmed' : 'hypothesis',
        'No assignments were returned',
        'No assignment was present in this complete snapshot. Dependency installation and later changes remain possible.',
        [assignmentRef],
        'Review the intended delivery plan before creating an assignment.',
        'A reviewed assignment can establish delivery targeting.',
        sourceDocs.assignments,
      );
    if (assignments.rows.length) {
      const exclusions = assignments.rows.filter(
        (a) => a.target?.['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget',
      );
      conclude(
        'targeting-unresolved',
        'unavailable',
        exclusions.length
          ? 'Exclusions are configured; membership is unresolved'
          : 'Device targeting is unresolved',
        'All assignment intents, groups, exclusions and filters must be considered together. This service does not infer membership or filter results from a device report.',
        [assignmentRef],
        'Check this device and user against each inclusion, exclusion and filter in Intune.',
        'Determine whether an effective assignment reaches this device.',
        sourceDocs.assignments,
      );
    }
    if (publication) {
      const p = add('publication', publication.id, publication.createdAt, {
        recipeId: publication.recipeId,
        buildId: publication.buildId,
        version: publication.version,
        updatesOnly: !!publication.updatesOnly,
        directoryBinding: publication.directoryId ? 'explicit' : 'legacy-local-record',
      });
      if (publication.updatesOnly)
        conclude(
          'update-only',
          'confirmed',
          'This publication updates existing installations',
          'The package was published with update-only semantics. Endpoint requirement evaluation is still needed to know whether this device qualifies.',
          [p, configRef],
          'Check for an older matching installation and the update requirement result.',
          'Establish eligibility without treating a missing installation as a failure.',
        );
      if (build)
        add('build-provenance', build.id, build.createdAt, {
          version: build.release?.version,
          architecture: build.release?.architecture,
          packageSha256: build.packageSha256,
          detectionSha256: build.detectionSha256,
          requirementSha256: build.requirementSha256,
          toolkitVersion: build.toolkitVersion,
          buildKey: build.buildKey,
        });
      const jobs = this.store
        .all('job', tenant.id)
        .filter((j) => j.payload?.recipeId === publication.recipeId)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .slice(0, 10);
      for (const j of jobs)
        add('factory-job', j.id, j.finishedAt || j.createdAt, {
          kind: j.kind,
          status: j.status,
          buildId: j.result?.buildId,
          scope: 'Factory execution only; not this endpoint',
        });
    }
    for (const rollout of this.store
      .all('rollout', tenant.id)
      .filter(
        (r) => r.appId === appId && (!r.directoryId || r.directoryId === tenant.directoryId),
      )) {
      const ref = add('rollout', rollout.id, rollout.updatedAt || rollout.createdAt, {
        status: rollout.status,
        rings: rollout.rings.map((r) => ({
          name: r.name,
          status: r.status,
          requireApproval: r.requireApproval,
          approvedAt: r.approvedAt,
          assignedAt: r.assignedAt,
          groupIds: r.groupIds,
          target: r.target,
          delayHours: r.delayHours,
        })),
      });
      const nextIndex = rollout.rings.findIndex((r) => r.status !== 'assigned'),
        stage = rollout.rings[nextIndex],
        anchor = nextIndex === 0 ? rollout.createdAt : rollout.rings[nextIndex - 1]?.assignedAt,
        due = Date.parse(anchor) + (stage?.delayHours || 0) * 3600000;
      if (rollout.status === 'active' && stage && Number.isFinite(due) && due > now)
        conclude(
          'delay-' + rollout.id,
          'confirmed',
          'A rollout delay has not elapsed',
          `The next stage is due no earlier than ${new Date(due).toISOString()}. Its delay is anchored to ${nextIndex === 0 ? 'rollout creation' : 'the preceding actual assignment'}.`,
          [ref],
          'Review the stage schedule and current targeting.',
          'The stage becomes eligible after its delay and remaining gates pass.',
        );
      const pending = rollout.rings.filter(
        (r) => r.status !== 'assigned' && r.requireApproval && !r.approvedAt,
      );
      if (pending.length && ['active', 'paused'].includes(rollout.status))
        conclude(
          'approval-' + rollout.id,
          'confirmed',
          'A rollout stage awaits approval',
          `${pending.length} stage(s) have not been approved. This is a rollout condition; membership is needed to establish whether it blocks this device.`,
          [ref, assignmentRef],
          'Review preceding stage evidence and the ring approval action.',
          'An explicit approval permits progression once other stage conditions pass.',
        );
      if (rollout.status === 'paused')
        conclude(
          'paused-' + rollout.id,
          'confirmed',
          'The rollout is paused',
          'Future stage assignments are paused. Assignments already in Intune remain effective.',
          [ref, assignmentRef],
          'Review the rollout error and existing assignments before resuming.',
          'Resume permits future stage processing after the cause is resolved.',
        );
    }
    for (const dependency of config?.dependencies?.dependencies || []) {
      const d = this.deviceReporting.detail(tenant.id, dependency.appId),
        observed = d.devices.rows.filter((r) => r.deviceId === deviceId),
        ref = add('dependency', dependency.appId, d.collectedAt, {
          mode: dependency.mode,
          rows: observed.map((r) => ({
            state: r.state,
            reportedAt: r.reportedAt,
            errorHex: r.errorHex,
          })),
        });
      if (observed.some((r) => r.state === 'failed' && !isWaiting(r)))
        conclude(
          'dependency-' + dependency.appId,
          'hypothesis',
          'A dependency has a failed observation',
          'The dependency report contains a failure on this device. Timing, detection and the parent attempt must be correlated before calling it the root cause.',
          [configRef, ref, ...refs],
          'Inspect the dependency attempt and parent IME evaluation for matching timestamps.',
          'A verified dependency correction may unblock the parent app.',
        );
      else if (!observed.length)
        conclude(
          'dependency-unknown-' + dependency.appId,
          'unavailable',
          'Dependency device evidence is missing',
          'The relationship exists but no device observation was collected for the dependency.',
          [configRef, ref],
          'Collect the dependency app report.',
          'Establish its reported state on this device.',
        );
    }
    if (this.softwareDiscovery && publication) {
      const inventory = this.softwareDiscovery.view(tenant.id);
      for (const app of inventory.apps.filter(
        (a) => a.selected?.kind === 'recipe' && a.selected.id === publication.recipeId,
      )) {
        const devices = this.store.get(
          'softwareDiscoveryDevices',
          `${tenant.id}:${app.id}`,
          tenant.id,
        );
        if (
          this.current(devices, tenant) &&
          devices.fingerprint === app.fingerprint &&
          devices.devices.some((d) => d.id === deviceId)
        ) {
          const ref = add('installed-software', app.id, devices.checkedAt, {
            name: app.name,
            version: app.version,
            architecture: app.architecture,
            matchConfidence: app.confidence,
            inventoryCheckedAt: inventory.sync?.checkedAt,
            deviceListComplete: devices.complete,
          });
          conclude(
            'inventory-' + app.id,
            'hypothesis',
            'Inventory contains a matching application',
            'Inventory collection and matching can lag or be ambiguous; this is not proof of current version, architecture or deployment success.',
            [ref, ...refs],
            'Compare the inventory timestamp and application identity with an app-specific endpoint observation.',
            'Resolve a reported-version discrepancy without assuming installation success.',
          );
        }
      }
    }
    for (const bundle of this.bundles(tenant, appId, deviceId)) {
      const ref = add('operator-support-bundle', bundle.id, bundle.bundle.collectedAt, {
        actor: bundle.actor,
        expiresAt: bundle.expiresAt,
        scope: bundle.scope,
        observations: bundle.bundle.observations,
        attestation: 'Operator supplied; not independently verified',
      });
      conclude(
        'support-' + bundle.id,
        'hypothesis',
        'Offline diagnostic observations are available',
        'An operator supplied structured observations from the designated device. Compare artifact hashes, timestamps and source context before relying on them.',
        [ref, ...refs],
        'Correlate each observation with the published package and the same installation attempt.',
        'Narrow a suspected detection, requirement, dependency or installer failure.',
      );
    }
    const endpoint = add('collection-coverage', null, generatedAt, {
      endpointProcessState: 'not-collected',
      fileRegistryValues: 'not-collected',
      membership: 'not-resolved',
      remediationExecuted: false,
    });
    conclude(
      'endpoint-unavailable',
      'unavailable',
      'Endpoint state is not collected',
      'No inference is made about running processes, files, registry values or an unobserved installation attempt.',
      [endpoint],
      'Use a scoped offline support request or Intune app diagnostics for the designated device.',
      'Obtain evidence before selecting a remedy.',
      sourceDocs.diagnostics,
    );
    return {
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId,
      deviceId,
      generatedAt,
      name: report.name,
      findings,
      evidence,
      supportRequests: this.requests(tenant, appId, deviceId),
    };
  }
  purge() {
    for (const kind of ['troubleshootingSupportRequest', 'troubleshootingSupportBundle'])
      for (const row of this.store.all(kind))
        if (
          Date.parse(row.expiresAt) <= this.now() ||
          this.store.get('tenant', row.tenantId)?.directoryId !== row.directoryId
        )
          this.store.remove(kind, row.id);
  }
  requests(tenant, appId, deviceId) {
    this.purge();
    return this.scopedRows('troubleshootingSupportRequest', tenant).filter(
      (r) => r.appId === appId && r.deviceId === deviceId,
    );
  }
  bundles(tenant, appId, deviceId) {
    this.purge();
    return this.scopedRows('troubleshootingSupportBundle', tenant).filter(
      (r) => r.appId === appId && r.deviceId === deviceId,
    );
  }
  request(tenant, appId, deviceId, input, actor) {
    this.subject(tenant, appId, deviceId);
    const data = z
      .object({
        expectedDirectoryId: z.string(),
        expiresHours: z.number().int().min(1).max(168),
        confirm: z.literal(true),
      })
      .strict()
      .parse(input);
    if (data.expectedDirectoryId !== tenant.directoryId) fail('Customer directory changed', 409);
    this.purge();
    if (this.scopedRows('troubleshootingSupportRequest', tenant).length >= 50)
      fail('Expire or remove an existing support request before creating another', 409);
    const createdAt = new Date(this.now()).toISOString(),
      expiresAt = new Date(this.now() + data.expiresHours * 3600000).toISOString();
    const result = this.store.put('troubleshootingSupportRequest', {
      id: randomUUID(),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId,
      deviceId,
      actor,
      createdAt,
      expiresAt,
      scope:
        'App-specific structured IME / PSADT / installer / lab observations; no raw logs, files, user data or commands',
      status: 'awaiting-upload',
    });
    this.store.audit(actor, tenant.id, 'troubleshooting.support.requested', {
      requestId: result.id,
      appId,
      deviceId,
      expiresAt,
    });
    return result;
  }
  preview(tenant, requestId, input) {
    this.directory(tenant);
    this.purge();
    const request = this.store.get(
      'troubleshootingSupportRequest',
      uuid.parse(requestId),
      tenant.id,
    );
    if (!this.current(request, tenant)) fail('Support request not found or expired', 404);
    if (Buffer.byteLength(JSON.stringify(input)) > 65536)
      fail('Support bundle exceeds 64 KiB', 413);
    const bundle = bundleSchema.parse(input);
    if (
      bundle.requestId !== request.id ||
      bundle.appId !== request.appId ||
      bundle.deviceId !== request.deviceId
    )
      fail('Bundle does not match the designated request, application and device', 409);
    if (
      Date.parse(bundle.collectedAt) > this.now() + 300000 ||
      Date.parse(bundle.collectedAt) < Date.parse(request.createdAt) ||
      bundle.observations.some(
        (o) => Date.parse(o.observedAt) > Date.parse(bundle.collectedAt) + 300000,
      )
    )
      fail('Bundle timestamps are inconsistent with this request');
    const sanitized = {
      bundle,
      scope: request.scope,
      expiresAt: request.expiresAt,
      requestId: request.id,
    };
    return {
      ...sanitized,
      revision: digest(sanitized),
      redaction:
        'Only the displayed allowlisted fields are retained. Other fields are discarded. Device ID and selected app ID remain necessary scope identifiers.',
    };
  }
  upload(tenant, requestId, input, actor) {
    const data = z
        .object({ bundle: z.unknown(), revision: sha, confirm: z.literal(true) })
        .strict()
        .parse(input),
      preview = this.preview(tenant, requestId, data.bundle);
    if (preview.revision !== data.revision) fail('Support preview changed; review it again', 409);
    const request = this.store.get('troubleshootingSupportRequest', requestId, tenant.id);
    if (request.status === 'uploaded')
      fail('This request already has a bundle; create a new request for another collection', 409);
    const result = this.store.transaction(() => {
      this.directory(tenant);
      const saved = this.store.put('troubleshootingSupportBundle', {
        id: randomUUID(),
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        appId: request.appId,
        deviceId: request.deviceId,
        actor,
        requestId,
        expiresAt: request.expiresAt,
        scope: preview.scope,
        bundle: preview.bundle,
        revision: preview.revision,
      });
      this.store.put('troubleshootingSupportRequest', {
        ...request,
        status: 'uploaded',
        bundleId: saved.id,
      });
      this.store.audit(actor, tenant.id, 'troubleshooting.support.uploaded', {
        requestId,
        bundleId: saved.id,
        revision: saved.revision,
      });
      return saved;
    });
    return result;
  }
  remove(tenant, requestId, actor) {
    this.directory(tenant);
    const r = this.store.get('troubleshootingSupportRequest', uuid.parse(requestId), tenant.id);
    if (!this.current(r, tenant)) fail('Support request not found', 404);
    this.store.transaction(() => {
      if (r.bundleId) this.store.remove('troubleshootingSupportBundle', r.bundleId);
      this.store.remove('troubleshootingSupportRequest', r.id);
      this.store.audit(actor, tenant.id, 'troubleshooting.support.removed', { requestId });
    });
    return { removed: true };
  }
}

export function registerTroubleshooting(scoped, { troubleshooting }) {
  const write = (req, res, next) =>
    req.user.role === 'viewer'
      ? res.status(403).json({ error: 'Viewers cannot collect investigation evidence' })
      : next();
  scoped.get('/troubleshooting/:appId/devices/:deviceId', (req, res) =>
    res.json(troubleshooting.investigate(req.tenant, req.params.appId, req.params.deviceId)),
  );
  scoped.post('/troubleshooting/:appId/devices/:deviceId/inspect', write, async (req, res) => {
    if (req.body.expectedDirectoryId !== req.tenant.directoryId)
      fail('Customer directory changed', 409);
    res.json(
      await troubleshooting.inspect(req.tenant, req.params.appId, req.params.deviceId, req.user.id),
    );
  });
  scoped.post('/troubleshooting/:appId/devices/:deviceId/support', write, (req, res) =>
    res
      .status(201)
      .json(
        troubleshooting.request(
          req.tenant,
          req.params.appId,
          req.params.deviceId,
          req.body,
          req.user.id,
        ),
      ),
  );
  scoped.post('/troubleshooting/support/:id/preview', write, (req, res) =>
    res.json(troubleshooting.preview(req.tenant, req.params.id, req.body)),
  );
  scoped.post('/troubleshooting/support/:id/upload', write, (req, res) =>
    res.status(201).json(troubleshooting.upload(req.tenant, req.params.id, req.body, req.user.id)),
  );
  scoped.delete('/troubleshooting/support/:id', write, (req, res) =>
    res.json(troubleshooting.remove(req.tenant, req.params.id, req.user.id)),
  );
}
import { isWaiting } from './reporting-summary.js';
