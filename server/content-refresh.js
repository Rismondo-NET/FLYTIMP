import { runningAppBuildPayload, runningAppSettings } from './running-app-settings.js';
import { mkdtempSync } from 'node:fs';
import { legacyDetectionEncoding } from './publication-scripts.js';
import { readFile } from 'node:fs/promises';
import { setImmediate as yieldBatch } from 'node:timers/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  buildKey,
  buildKeySourceFiles,
  currentBuildKey,
  isCurrentBuild,
  hash,
  packageRequestKey,
  updateMarkerId,
} from './reuse.js';
import { effectiveSettings } from './profiles.js';
import { discoveryKey } from './domain.js';
import { assertRecipeTemplateText, assertReleaseTemplateText } from './script-template-text.js';
import { applyInstallerRule } from './catalogue.js';
import { contentPublicationScope } from './content-refresh-policy.js';
import { reportEvidenceFreshnessMs } from './device-reporting.js';
import { deploymentLines } from './update-policy.js';
import { rebuildFacts } from './stale-rebuilds.js';
import {
  contentArtifacts,
  contentFingerprintNormalizationVersion,
  contentAssessmentRevision,
} from './content-artifacts.js';

// Use the authoritative reuse inputs, with asynchronous reads for background assessment.
export async function contentBuildKeyInputs(root) {
  const read = async (path, missing) => {
    try {
      return await readFile(join(root, path));
    } catch (error) {
      if (error.code === 'ENOENT') return missing;
      throw error;
    }
  };
  const [runtimeText, ...sources] = await Promise.all([
    read('runtime/runtime-lock.json', null),
    ...buildKeySourceFiles.map((path) => read(path, '')),
  ]);
  const runtime =
    runtimeText === null ? {} : JSON.parse(String(runtimeText).replace(/^\uFEFF/, ''));
  delete runtime.initializedAt;
  return { runtime, sources };
}

export const contentReasons = Object.freeze({
  detection: 'The logic that confirms installation changed.',
  requirement: 'Update eligibility or platform requirements changed.',
  commands: 'Installation or removal commands changed.',
  payload: 'Files or executable logic inside the package changed.',
  cosmetic: 'Presentation or comments changed; device behaviour is equivalent.',
});
export function compareContent(published, expected, updatesOnly) {
  const classes = ['detection', ...(updatesOnly ? ['requirement'] : []), 'commands', 'payload'];
  const unknown = classes.filter((key) => !published?.[key] || !expected?.[key]);
  const reasons = classes.filter(
    (key) => published?.[key] && expected?.[key] && published[key] !== expected[key],
  );
  for (const [key, reason] of [
    ['requirementProperties', 'requirement'],
    ...(updatesOnly ? [['updateCommands', 'commands']] : []),
  ]) {
    if (!published?.[key] || !expected?.[key]) unknown.push(key);
    else if (published[key] !== expected[key] && !reasons.includes(reason)) reasons.push(reason);
  }
  if (
    !reasons.length &&
    !unknown.length &&
    published.cosmetic &&
    expected.cosmetic &&
    published.cosmetic !== expected.cosmetic
  )
    reasons.push('cosmetic');
  return {
    state: reasons.length ? 'behind' : unknown.length ? 'unknown' : 'current',
    reasons,
    unknown,
    changed: reasons.length
      ? reasons
          .map((key, index) => {
            const text = contentReasons[key].replace(/\.$/, '');
            return index ? text[0].toLowerCase() + text.slice(1) : text;
          })
          .join('; ') + '.'
      : unknown.length
        ? 'Retained evidence is insufficient to compare the published content.'
        : 'Published behaviour matches the current catalogue and generator.',
  };
}

export function automaticContentSafe(comparison, published, expected) {
  return (
    comparison.state === 'behind' &&
    !comparison.unknown.length &&
    comparison.reasons.some((reason) => ['detection', 'requirement'].includes(reason)) &&
    comparison.reasons.every(
      (reason) =>
        ['detection', 'requirement'].includes(reason) ||
        (reason === 'payload' &&
          published?.payloadExceptDetection &&
          published.payloadExceptDetection === expected?.payloadExceptDetection),
    )
  );
}

// Only publications retaining relationship metadata belong in this small cross-profile index.
const publicationRelationships =
  "(json_extract(body,'$.dependencyConfiguration.enabled')=1 OR coalesce(json_extract(body,'$.handover.supersedes'),'')!='' OR json_array_length(json_extract(body,'$.installerFamilySupersedes'))>0)";
const snapshotTime =
  "coalesce(json_extract(body,'$.createdAt'),json_extract(body,'$.live.collectedAt'),json_extract(body,'$.updatedAt'),'')";
const relationshipCacheMs = 30000;
const rebuildBatchSchema = z
  .object({
    rows: z
      .array(
        z
          .object({
            publicationId: z.string().min(1).max(200),
            revision: z.string().length(64),
          })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();

export class ContentRefresh {
  constructor(
    store,
    worker,
    {
      now = worker.now || store.now,
      measure = contentArtifacts,
      yieldControl = yieldBatch,
      assessmentBatchSize = 5,
      scanIntervalMinutes = 5,
    } = {},
  ) {
    this.store = store;
    this.worker = worker;
    this.now = now;
    this.measure = measure;
    this.yieldControl = yieldControl;
    this.assessmentBatchSize = z.number().int().min(1).max(50).parse(assessmentBatchSize);
    this.scanIntervalMs = z.number().int().min(1).max(60).parse(scanIntervalMinutes) * 60000;
    this.epoch = '';
    this.nextScan = 0;
    this.busy = false;
    this.cursor = '';
    this.relationshipTargets = new Map();
    store.db
      .exec(`CREATE INDEX IF NOT EXISTS content_build_key ON records(tenant,json_extract(body,'$.recipeId'),json_extract(body,'$.buildKey'),json_extract(body,'$.createdAt')) WHERE kind='build';
      CREATE INDEX IF NOT EXISTS content_publication_scope ON records(tenant,json_extract(body,'$.recipeId'),json_extract(body,'$.directoryId')) WHERE kind='publication';
      CREATE INDEX IF NOT EXISTS content_assessment_recipe ON records(tenant,json_extract(body,'$.directoryId'),json_extract(body,'$.recipeId')) WHERE kind='contentAssessment';
      CREATE INDEX IF NOT EXISTS content_publication_app ON records(tenant,json_extract(body,'$.appId')) WHERE kind='publication';
      CREATE INDEX IF NOT EXISTS content_publication_relationships ON records(tenant) WHERE kind='publication' AND ${publicationRelationships};
      CREATE INDEX IF NOT EXISTS content_relationship_directory ON records(kind,tenant,json_extract(body,'$.directoryId')) WHERE kind IN ('profileDependencies','versionTransition','desiredSnapshot');
      CREATE INDEX IF NOT EXISTS content_snapshot_relationship_scope ON records(tenant,json_extract(body,'$.directoryId'),json_extract(body,'$.appId')) WHERE kind='desiredSnapshot';
      CREATE INDEX IF NOT EXISTS content_snapshot_latest ON records(tenant,json_extract(body,'$.directoryId'),json_extract(body,'$.appId'),${snapshotTime} DESC) WHERE kind='desiredSnapshot';`);
  }
  assessmentContext(tenant, context = undefined) {
    return context?.tenantId === tenant.id &&
      context.directoryId === tenant.directoryId &&
      context.profiles instanceof Map
      ? context
      : {
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          profiles: new Map(),
          setting: undefined,
        };
  }
  rows(tenant, recipeId, context = undefined, publicationIds = undefined) {
    if (!tenant.directoryId) return [];
    const rows = this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='contentAssessment' AND tenant=? AND json_extract(body,'$.directoryId')=?" +
          (recipeId ? " AND json_extract(body,'$.recipeId')=?" : '') +
          (publicationIds ? ` AND id IN (${publicationIds.map(() => '?').join(',')})` : ''),
      )
      .all(
        tenant.id,
        tenant.directoryId,
        ...(recipeId ? [recipeId] : []),
        ...(publicationIds || []),
      );
    // These reads and comparisons are synchronous. Resolve each recipe only once;
    // nothing here writes settings or yields to a worker/customer edit.
    const assessment = this.assessmentContext(tenant, context);
    const profiles = assessment.profiles;
    const inputsFor = (recipe) => {
      if (!profiles.has(recipe.id)) {
        assessment.setting ||= runningAppSettings(this.store, tenant).setting;
        profiles.set(
          recipe.id,
          hash(
            runningAppBuildPayload(
              this.store,
              tenant,
              { recipe, settings: effectiveSettings(tenant, recipe) },
              assessment.setting,
            ),
          ),
        );
      }
      return profiles.get(recipe.id);
    };
    // Matches store.get('build', id, tenant) truthiness for missing/foreign rows
    // and retained/tombstoned builds. Unlike get(), this does not decode corrupt
    // non-JSON bodies, which the old check surfaced as a parse error.
    const buildExists = this.store.db.prepare(
      "SELECT 1 FROM records WHERE kind='build' AND id=? AND tenant=?",
    );
    return rows
      .map((row) => this.store.decode('contentAssessment', row, tenant.id))
      .filter((row) => {
        const publication = this.store.get('publication', row.publicationId, tenant.id);
        return (
          publication &&
          !publication.deletedAt &&
          publication.appId === row.appId &&
          (!publication.directoryId || publication.directoryId === tenant.directoryId)
        );
      })
      .map((row) => {
        const publication = this.store.get('publication', row.publicationId, tenant.id);
        const recipe = this.store.get('recipe', row.recipeId, tenant.id);
        const valid =
          this.epoch &&
          row.epoch === this.epoch &&
          publication.buildId === row.publishedBuildId &&
          buildExists.get(row.publishedBuildId, tenant.id) &&
          recipe &&
          row.inputs === inputsFor(recipe);
        return valid
          ? row
          : {
              ...row,
              state: 'unknown',
              reasons: [],
              unknown: ['assessment'],
              changed: 'Content comparison is waiting for a fresh local assessment.',
            };
      });
  }
  publicationCoverage(tenant, rows, recipeId) {
    if (!tenant.directoryId) return [];
    const assessedByRecipe = new Map();
    for (const row of rows) {
      if (!row.unknown.includes('assessment'))
        assessedByRecipe.set(row.recipeId, (assessedByRecipe.get(row.recipeId) || 0) + 1);
    }
    // Count eligible publications using indexed projections, without loading any build.
    return this.store.db
      .prepare(
        "SELECT json_extract(body,'$.recipeId') AS recipeId, count(*) AS publications FROM records WHERE kind='publication' AND tenant=? AND coalesce(json_extract(body,'$.deletedAt'),'')='' AND coalesce(json_extract(body,'$.appId'),'')!='' AND coalesce(json_extract(body,'$.recipeId'),'')!='' AND (coalesce(json_extract(body,'$.directoryId'),'')='' OR json_extract(body,'$.directoryId')=?)" +
          (recipeId ? " AND json_extract(body,'$.recipeId')=?" : '') +
          " GROUP BY json_extract(body,'$.recipeId')",
      )
      .all(tenant.id, tenant.directoryId, ...(recipeId ? [recipeId] : []))
      .map((group) => {
        const publications = Number(group.publications);
        const assessed = assessedByRecipe.get(String(group.recipeId)) || 0;
        return {
          recipeId: String(group.recipeId),
          publications,
          assessed,
          awaitingAssessment: Math.max(0, publications - assessed),
        };
      });
  }
  deliveryScope(
    tenant,
    recipeId,
    inventory = this.store.get('inventory', tenant.id, tenant.id),
    targets = this.localRelationshipTargets(tenant),
  ) {
    const { publications, heads, sources } = contentPublicationScope(this.store, tenant, recipeId);
    const delivering = new Set([...heads, ...sources]);
    const apps = this.assignmentApps(tenant, inventory);
    for (const pub of publications) {
      const app = apps.get(pub.appId);
      // Only a positively known empty assignment state can remove a superseded publication.
      if (
        targets.has(null) ||
        targets.has(pub.appId) ||
        app?.assignmentKnown !== true ||
        app.assigned !== false
      )
        delivering.add(pub.id);
    }
    return delivering;
  }
  assignmentApps(tenant, inventory) {
    return new Map(
      (this.assignmentInventoryUsable(tenant, inventory) ? inventory.apps || [] : []).map((app) => [
        app.id,
        app,
      ]),
    );
  }
  assignmentInventoryUsable(tenant, inventory, now = this.now()) {
    return (
      inventory?.directoryId === tenant.directoryId &&
      inventory.complete === true &&
      Number.isFinite(Date.parse(inventory.checkedAt)) &&
      Date.parse(inventory.checkedAt) <= now + 300000 &&
      now - Date.parse(inventory.checkedAt) <= reportEvidenceFreshnessMs
    );
  }
  independentlyDeliveringApps(tenant) {
    // Use the same explicit ordering as contentPublicationScope: deploymentLines keeps
    // input order when timestamps tie, including legacy publications without a directory.
    // Scalar projections avoid hydrating retained publication bodies across profiles.
    const publications = this.store.db
      .prepare(
        "SELECT id, json_extract(body,'$.recipeId') AS recipeId, json_extract(body,'$.appId') AS appId, json_extract(body,'$.createdAt') AS createdAt, json_extract(body,'$.updatesOnly') AS updatesOnly FROM records WHERE kind='publication' AND tenant=? AND coalesce(json_extract(body,'$.deletedAt'),'')='' AND coalesce(json_extract(body,'$.appId'),'')!='' AND (coalesce(json_extract(body,'$.directoryId'),'')='' OR json_extract(body,'$.directoryId')=?) ORDER BY json_extract(body,'$.recipeId'), json_extract(body,'$.directoryId'), rowid",
      )
      .all(tenant.id, tenant.directoryId);
    const apps = this.assignmentApps(tenant, this.store.get('inventory', tenant.id, tenant.id));
    const byRecipe = new Map();
    const delivering = new Set();
    for (const pub of publications) {
      if (!byRecipe.has(pub.recipeId)) byRecipe.set(pub.recipeId, []);
      byRecipe.get(pub.recipeId).push(pub);
      const app = apps.get(pub.appId);
      if (app?.assignmentKnown !== true || app.assigned !== false) delivering.add(pub.appId);
    }
    for (const [recipeId, pubs] of byRecipe) {
      const sub = this.store.get('subscription', tenant.id + ':' + recipeId, tenant.id);
      const sources = sub?.inheritanceSources
        ? Object.values(sub.inheritanceSources)
        : [sub?.inheritFromPublicationId];
      const ids = new Set([...deploymentLines(pubs).map((line) => line.publicationId), ...sources]);
      for (const pub of pubs) if (ids.has(pub.id)) delivering.add(pub.appId);
    }
    return { delivering, knownApps: new Set(publications.map((pub) => pub.appId)) };
  }
  localRelationshipTargets(tenant) {
    const now = this.now();
    const inventory = this.store.get('inventory', tenant.id, tenant.id);
    const key =
      this.store.revisions([
        'publication',
        'profileDependencies',
        'versionTransition',
        'desiredSnapshot',
        'subscription',
        'inventory',
      ]) +
      ':' +
      tenant.directoryId +
      ':' +
      this.assignmentInventoryUsable(tenant, inventory, now);
    const cached = this.relationshipTargets.get(tenant.id);
    if (cached?.key === key && now >= cached.at && now - cached.at < relationshipCacheMs)
      return cached.targets;
    const { delivering: deliveringSources, knownApps } = this.independentlyDeliveringApps(tenant);
    const scope =
      "coalesce(json_extract(body,'$.deletedAt'),'')='' AND coalesce(json_extract(body,'$.appId'),'')!='' AND (coalesce(json_extract(body,'$.directoryId'),'')='' OR json_extract(body,'$.directoryId')=?)";
    const publications = this.store.db
      .prepare(
        "SELECT body FROM records INDEXED BY content_publication_relationships WHERE kind='publication' AND tenant=? AND " +
          publicationRelationships +
          ' AND ' +
          scope,
      )
      .all(tenant.id, tenant.directoryId)
      .map((row) => this.store.decode('publication', row, tenant.id));
    const targets = new Set();
    const add = (appId) => {
      // Null is conservative unknown scope: no local target can be proven inactive.
      targets.add(appId || null);
    };
    const relationships = (rows) => {
      for (const row of rows) {
        if (row.targetType !== 'parent' && row.sourceId && row.sourceId !== row.appId) continue;
        const source = row.targetType === 'parent' ? row.targetId : row.appId;
        if (knownApps.has(source) && !deliveringSources.has(source)) continue;
        if (row.snapshotCaptured === 0) {
          add(null);
          continue;
        }
        if (row.snapshotCaptured === 1 && row.emptySnapshot) continue;
        // Retained unsupported types are unknown delivery evidence, not proof of inactivity.
        if (row.targetType === 'parent') add(row.appId);
        else add(row.targetId);
      }
    };
    for (const pub of publications) {
      if (!deliveringSources.has(pub.appId)) continue;
      const config = pub.dependencyConfiguration;
      if (config?.enabled && (!config.directoryId || config.directoryId === tenant.directoryId))
        for (const dependency of config.dependencies || []) add(dependency.appId);
      if (pub.handover?.supersedes) add(pub.handover.supersedes);
      for (const id of pub.installerFamilySupersedes || []) {
        const prior = this.store.get('publication', id, tenant.id);
        add(
          prior && (!prior.directoryId || prior.directoryId === tenant.directoryId)
            ? prior.appId
            : null,
        );
      }
    }
    const liveScope = scope.replaceAll('body', 'p.body');
    const live = (field, value) =>
      `EXISTS (SELECT 1 FROM records p WHERE p.kind='publication' AND p.tenant=r.tenant AND json_extract(p.body,'$.${field}')=${value} AND ${liveScope})`;
    // Return only relationship target scalars from live sources. Retained Graph bodies never
    // cross this read boundary, and unrelated historic profiles/snapshots are excluded in SQL.
    for (const row of this.store.db
      .prepare(
        "SELECT json_extract(d.value,'$.appId') AS targetId FROM records r, json_each(r.body,'$.dependencies') d WHERE r.kind='profileDependencies' AND r.tenant=? AND json_extract(r.body,'$.directoryId')=? AND json_extract(r.body,'$.enabled')=1 AND " +
          live('recipeId', "json_extract(r.body,'$.recipeId')"),
      )
      .all(tenant.id, tenant.directoryId, tenant.directoryId))
      // Profile policy has no version-specific source; its live line head delivers independently.
      add(row.targetId);
    const projection = (appId) =>
      `SELECT json_extract(link.value,'$.targetId') AS targetId, json_extract(link.value,'$.targetType') AS targetType, json_extract(link.value,'$.sourceId') AS sourceId, ${appId} AS appId`;
    relationships(
      this.store.db
        .prepare(
          projection("json_extract(r.body,'$.sourceAppId')") +
            " FROM records r, json_each(r.body,'$.configurationSnapshot.sourceRelationships') link WHERE r.kind='versionTransition' AND r.tenant=? AND json_extract(r.body,'$.directoryId')=? AND " +
            live('appId', "json_extract(r.body,'$.sourceAppId')"),
        )
        .all(tenant.id, tenant.directoryId, tenant.directoryId),
    );
    for (const path of ['before', 'desired'])
      relationships(
        this.store.db
          .prepare(
            projection("json_extract(step.value,'$.appId')") +
              ` FROM records r, json_each(r.body,'$.steps') step, json_each(step.value,'$.${path}') link WHERE r.kind='versionTransition' AND r.tenant=? AND json_extract(r.body,'$.directoryId')=? AND json_extract(step.value,'$.kind')='relationships' AND ` +
              live('appId', "json_extract(step.value,'$.appId')"),
          )
          .all(tenant.id, tenant.directoryId, tenant.directoryId),
      );
    const capturedRelationships =
      "json_type(body,'$.live.raw.dependencies')='array' AND json_extract(body,'$.live.unavailable.dependencies') IS NULL";
    const snapshotOrder = snapshotTime.replaceAll('body', 's.body') + ' DESC, s.rowid DESC';
    const snapshotFrom =
      " FROM records s INDEXED BY content_snapshot_latest WHERE s.kind='desiredSnapshot' AND s.tenant=p.tenant AND json_extract(s.body,'$.directoryId')=? AND json_extract(s.body,'$.appId')=json_extract(p.body,'$.appId')";
    // Inspect at most five candidate metadata records; expand only the newest captured array.
    // If none captured relationships, select the newest failed snapshot as unknown evidence.
    const capturedSnapshot =
      'SELECT recent.id FROM (SELECT s.id, ' +
      capturedRelationships.replaceAll('body', 's.body') +
      ' AS captured, ' +
      snapshotTime.replaceAll('body', 's.body') +
      ' AS time, s.rowid AS ordinal' +
      snapshotFrom +
      ' ORDER BY ' +
      snapshotOrder +
      ' LIMIT 5) recent WHERE recent.captured=1 ORDER BY recent.time DESC, recent.ordinal DESC LIMIT 1';
    relationships(
      this.store.db
        .prepare(
          projection("json_extract(r.body,'$.appId')") +
            ', CASE WHEN ' +
            capturedRelationships.replaceAll('body', 'r.body') +
            " THEN 1 ELSE 0 END AS snapshotCaptured, link.value IS NULL AS emptySnapshot FROM records r LEFT JOIN json_each(r.body,'$.live.raw.dependencies') link WHERE r.kind='desiredSnapshot' AND r.id IN (SELECT coalesce((" +
            capturedSnapshot +
            '), (SELECT s.id' +
            snapshotFrom +
            ' ORDER BY ' +
            snapshotOrder +
            " LIMIT 1)) FROM records p WHERE p.kind='publication' AND p.tenant=? AND " +
            liveScope +
            ')',
        )
        .all(tenant.directoryId, tenant.directoryId, tenant.id, tenant.directoryId),
    );
    this.relationshipTargets.set(tenant.id, { key, at: now, targets });
    return targets;
  }
  deliveryRows(tenant, recipeId, context = undefined, requestKeys = undefined) {
    const rows = this.rows(tenant, recipeId, context),
      scopes = new Map();
    const inventory = this.store.get('inventory', tenant.id, tenant.id);
    const targets = rows.length ? this.localRelationshipTargets(tenant) : new Set();
    const scoped = rows.map((row) => {
      if (!scopes.has(row.recipeId))
        scopes.set(row.recipeId, this.deliveryScope(tenant, row.recipeId, inventory, targets));
      return { ...row, delivering: scopes.get(row.recipeId).has(row.publicationId) };
    });
    return rebuildFacts(this.store, tenant, scoped, requestKeys);
  }
  view(tenant, recipeId, context = undefined) {
    const assessment = this.assessmentContext(tenant, context);
    const rows = this.deliveryRows(tenant, recipeId, assessment);
    const coverage = this.publicationCoverage(tenant, rows, recipeId);
    return {
      rows,
      coverage,
      policy:
        this.worker.contentRefreshPolicy
          ?.plans(tenant, recipeId ? assessment : { ...assessment, rows })
          .filter((plan) => !recipeId || plan.recipeId === recipeId) || [],
      mode: this.worker.contentRefreshPolicy
        ? this.worker.contentRefreshPolicy.mode(tenant)
        : 'approve-first',
      counts: {
        publications: coverage.reduce((sum, row) => sum + row.publications, 0),
        assessed: coverage.reduce((sum, row) => sum + row.assessed, 0),
        awaitingAssessment: coverage.reduce((sum, row) => sum + row.awaitingAssessment, 0),
        behind: rows.filter((row) => row.state === 'behind').length,
        applications: new Set(
          rows.filter((row) => row.state === 'behind').map((row) => row.recipeId),
        ).size,
        attention: rows.filter(
          (row) =>
            row.delivering &&
            row.reasons.some((reason) => ['detection', 'requirement'].includes(reason)),
        ).length,
        unknown: rows.filter((row) => row.state === 'unknown').length,
      },
    };
  }
  async publishedFingerprints(publication, build) {
    const actual = await this.fingerprints(build);
    const expectedHash = build.detectionSha256?.toLowerCase();
    const recordedHash = publication.publishedDetectionSha256?.toLowerCase();
    if (!actual?.detection || !expectedHash || expectedHash === recordedHash) return actual;
    if (!recordedHash && build.detectionTransport === 'file-bytes') return actual;
    const legacy = await legacyDetectionEncoding(build);
    if (!legacy) return { ...actual, detection: null };
    return legacy.equivalent && (!recordedHash || recordedHash === legacy.legacyHash)
      ? actual
      : {
          ...actual,
          detection: hash([actual.detection, recordedHash || 'legacy-script-encoding']),
        };
  }
  async fingerprints(build) {
    const cached = build.contentFingerprints;
    const complete =
      cached &&
      [
        'detection',
        'requirement',
        'requirementProperties',
        'commands',
        'updateCommands',
        'payload',
        'payloadExceptDetection',
      ].every((key) => !!cached[key]);
    if (
      cached?.schema === 1 &&
      cached.normalizationVersion === contentFingerprintNormalizationVersion &&
      (complete || this.now() < Date.parse(build.contentFingerprintsRetryAt || ''))
    )
      return cached;
    const contentFingerprints = {
      ...(await this.measure(this.worker.root, { mode: 'measure', build })),
      normalizationVersion: contentFingerprintNormalizationVersion,
    };
    // Optional fields preserve the original build key and evidence. No record-kind migration.
    const latest = this.store.get('build', build.id, build.tenantId);
    if (!latest) return null;
    this.store.put('build', {
      ...latest,
      contentFingerprints,
      contentFingerprintsRetryAt: new Date(this.now() + 3600000).toISOString(),
    });
    return contentFingerprints;
  }
  release(recipe, published) {
    const current = this.store.get('release', recipe.tenantId + ':' + recipe.id, recipe.tenantId);
    if (
      current?.version === published.release.version &&
      current.discoveryKey === discoveryKey(recipe)
    )
      return applyInstallerRule(recipe, current);
    return applyInstallerRule(
      recipe,
      structuredClone(published.release),
      published.installerSha256,
    );
  }
  candidate(tenantId, recipeId, key) {
    const row = this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='build' AND tenant=? AND json_extract(body,'$.recipeId')=? AND json_extract(body,'$.buildKey')=? ORDER BY json_extract(body,'$.createdAt') DESC LIMIT 1",
      )
      .get(tenantId, recipeId, key);
    return row ? this.store.decode('build', row, tenantId) : null;
  }
  async assess(tenant, publication, inputs, expectedCache = new Map()) {
    const authored = this.store.get('recipe', publication.recipeId, tenant.id);
    const resolved =
      authored &&
      runningAppBuildPayload(this.store, tenant, {
        recipe: authored,
        settings: effectiveSettings(tenant, authored),
      });
    const recipe = resolved?.recipe;
    const published = this.store.get('build', publication.buildId || '', tenant.id);
    const settings = resolved?.settings;
    const release = published && recipe && this.release(recipe, published);
    const inputHash = hash({ recipe, settings });
    const keyId =
      'build-key:' + hash([tenant.id, recipe?.id, inputHash, release, published?.installerSha256]);
    if (release && !expectedCache.has(keyId)) {
      const payload = runningAppBuildPayload(this.store, tenant, { recipe, settings, release });
      const requested = buildKey(this.worker.root, payload, inputs);
      const knownKey = currentBuildKey(this.worker.root, payload, published, inputs) || requested;
      const candidate =
        this.candidate(tenant.id, recipe.id, knownKey) ||
        this.store
          .buildsForRecipe(tenant.id, recipe.id)
          .filter(
            (build) =>
              build.installerFacts &&
              (release.sha256 ||
                !published.installerSha256 ||
                build.installerSha256 === published.installerSha256),
          )
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .find((build) => isCurrentBuild(this.worker.root, payload, build, inputs));
      const latest = this.store.get('release', tenant.id + ':' + recipe.id, tenant.id);
      expectedCache.set(keyId, {
        expectedKey: candidate?.buildKey || knownKey,
        candidate,
        // The build that the next update check would request for the version that it found last.
        requestKeys:
          latest?.version === release.version
            ? [requested, packageRequestKey(this.worker.root, payload, inputs)]
            : [],
      });
    }
    const { expectedKey, candidate, requestKeys } = (release && expectedCache.get(keyId)) || {};
    const assessmentKey = hash([
      tenant.directoryId,
      this.epoch,
      publication.buildId,
      publication.updatesOnly,
      publication.publishedDetectionSha256,
      inputHash,
      expectedKey,
      candidate?.id,
      requestKeys,
    ]);
    const old = this.store.get('contentAssessment', publication.id, tenant.id);
    if (old?.state === 'behind' && !expectedCache.has(tenant.id))
      expectedCache.set(tenant.id, this.store.overviews('job', tenant.id));
    if (
      old?.assessmentKey === assessmentKey &&
      old.directoryId === tenant.directoryId &&
      ((old.state !== 'unknown' && !old.unknown?.length) ||
        this.now() < Date.parse(old.retryAt || '')) &&
      // The end of a build is compared once, also when its package is not the expected one.
      !(
        old.state === 'behind' &&
        expectedCache
          .get(tenant.id)
          .some(
            (job) =>
              job.finishedAt > old.checkedAt &&
              job.kind === 'build' &&
              job.payload.recipeId === publication.recipeId,
          )
      )
    )
      return old;
    const at = new Date(this.now()).toISOString();
    let actual = null,
      expected = null,
      error = null,
      errorCode = null;
    if (published && recipe) {
      try {
        actual = await this.publishedFingerprints(publication, published);
        // A stored recipe from an earlier release may carry marker text: unknown until it is edited.
        assertRecipeTemplateText(recipe);
        // Text from the application source reaches the generator too; the recipe cannot change it.
        assertReleaseTemplateText(release);
        const cacheKey = tenant.id + ':' + recipe.id + ':' + expectedKey;
        if (!expectedCache.has(cacheKey)) {
          expectedCache.set(
            cacheKey,
            candidate
              ? await this.fingerprints(candidate)
              : await this.measure(this.worker.root, {
                  mode: 'preview',
                  build: published,
                  recipe,
                  settings,
                  release,
                  markerId: updateMarkerId(recipe),
                  dataDir: this.worker.dataDir,
                  scratch: mkdtempSync(join(this.worker.dataDir, 'content-preview-')),
                }),
          );
        }
        expected = expectedCache.get(cacheKey);
      } catch (caught) {
        error = String(caught.message || caught).slice(0, 500);
        errorCode = typeof caught.code === 'string' ? caught.code : null;
      }
    }
    // A pruned published build is never inferred current from its surviving publication key.
    const comparison = compareContent(actual, expected, publication.updatesOnly);
    const fingerprint = hash([expectedKey, comparison.state, comparison.reasons]);
    const assessment = this.store.put('contentAssessment', {
      id: publication.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      publicationId: publication.id,
      recipeId: publication.recipeId,
      appId: publication.appId,
      application: recipe?.name || publication.appId,
      version: publication.version,
      kind: publication.updatesOnly ? 'Update-only' : 'Install',
      updatesOnly: !!publication.updatesOnly,
      publishedBuildId: publication.buildId || null,
      expectedBuildId: candidate?.id || null,
      expectedBuildKey: expectedKey || null,
      requestKeys,
      epoch: this.epoch,
      inputs: inputHash,
      assessmentKey,
      fingerprint,
      ...comparison,
      automaticSafe: automaticContentSafe(comparison, actual, expected),
      error,
      errorCode,
      since: old?.fingerprint === fingerprint ? old.since : at,
      checkedAt: at,
      retryAt: comparison.unknown.length ? new Date(this.now() + 3600000).toISOString() : null,
    });
    // Nobody is asked about a package that the next update check rebuilds.
    const row =
      assessment.state === 'behind' &&
      this.deliveryRows(tenant, recipe.id).find((item) => item.publicationId === publication.id);
    if (!row || row.rebuild !== 'scheduled')
      await this.worker.contentRefreshPolicy?.assessmentChanged(tenant, assessment);
    return assessment;
  }
  async *publications() {
    const page = this.store.db.prepare(
      "SELECT id,tenant,body FROM records WHERE kind='publication' AND id>? ORDER BY id LIMIT 10",
    );
    const start = this.cursor;
    let last = start,
      wrapped = false;
    while (true) {
      const batch = page.all(last);
      if (!batch.length) {
        if (wrapped || !start) return;
        wrapped = true;
        last = '';
        continue;
      }
      for (const raw of batch) {
        const id = String(raw.id);
        if (wrapped && id > start) return;
        this.cursor = last = id;
        // One publication per turn, including unchanged or out-of-scope rows.
        await this.yieldControl();
        yield { tenantId: String(raw.tenant), publication: this.store.decode('publication', raw) };
      }
    }
  }
  queueStaleRebuilds(tenant, input, actor, revisions) {
    const { rows } = rebuildBatchSchema.parse(input);
    const publicationIds = [...new Set(rows.map((row) => row.publicationId))];
    const assessments = new Map(
      this.rows(tenant, undefined, undefined, publicationIds).map((row) => [
        row.publicationId,
        row,
      ]),
    );
    const jobs = new Map();
    const results = rows.map(({ publicationId, revision }) => {
      const assessment = assessments.get(publicationId);
      if (assessment?.state !== 'behind')
        return {
          publicationId,
          status: 'skipped',
          reason: 'No current stale assessment for this publication.',
        };
      try {
        const { recipeId, version } = assessment;
        const preview = revisions.rebuildPreview(tenant, recipeId, { version });
        if (preview.revision !== revision)
          return {
            publicationId,
            status: 'failed',
            reason: 'Application settings or release changed. Review the rebuild again.',
          };
        const previous = this.store.get('build', preview.previousBuildId || '', tenant.id);
        if (preview.current && !previous?.artifactsDeletedAt)
          return {
            publicationId,
            status: 'skipped',
            reason: 'A current rebuilt package already exists.',
          };
        const key = JSON.stringify([recipeId, version]);
        if (jobs.has(key)) return { publicationId, status: 'reused', jobId: jobs.get(key) };
        const job = revisions.rebuild(tenant, recipeId, { version, revision }, actor, 'operator');
        jobs.set(key, job.id);
        return { publicationId, status: 'queued', jobId: job.id };
      } catch (error) {
        return { publicationId, status: 'failed', reason: error.message };
      }
    });
    return { results };
  }
  async tick() {
    if (this.busy || this.now() < this.nextScan) return;
    this.busy = true;
    this.nextScan = this.now() + this.scanIntervalMs;
    try {
      const inputs = await contentBuildKeyInputs(this.worker.root);
      this.epoch = hash([
        inputs,
        contentFingerprintNormalizationVersion,
        contentAssessmentRevision,
      ]);
      const expected = new Map();
      const tenants = new Map();
      // Indexed keyset pages bound memory; assessment yields between every publication.
      let remaining = this.assessmentBatchSize;
      for await (const { tenantId, publication } of this.publications()) {
        if (!tenants.has(tenantId)) tenants.set(tenantId, this.store.get('tenant', tenantId));
        const tenant = tenants.get(tenantId);
        if (
          !tenant?.directoryId ||
          publication.deletedAt ||
          !publication.recipeId ||
          !publication.appId ||
          (publication.directoryId && publication.directoryId !== tenant.directoryId)
        )
          continue;
        const old = this.store.get('contentAssessment', publication.id, tenant.id);
        try {
          const assessed = await this.assess(tenant, publication, inputs, expected);
          if (
            old?.assessmentKey !== assessed.assessmentKey ||
            old?.checkedAt !== assessed.checkedAt
          )
            remaining--;
        } catch (error) {
          this.store.audit('scheduler', tenant.id, 'contentRefresh.assessment.failed', {
            publicationId: publication.id,
            message: String(error.message || error).slice(0, 500),
          });
          remaining--;
        }
        if (remaining <= 0) break;
      }
    } catch (error) {
      try {
        this.store.audit('scheduler', '', 'contentRefresh.scan.failed', {
          message: String(error.message || error).slice(0, 500),
        });
      } catch {
        /* Store can close while the worker's background control pass finishes. */
      }
    } finally {
      this.busy = false;
    }
  }
}

export function registerContentRefresh(scoped, service, revisions) {
  scoped.get('/content-refresh', (req, res) => res.json(service.view(req.tenant)));
  scoped.post('/content-refresh/queue-stale-rebuilds', (req, res) =>
    res.status(202).json(service.queueStaleRebuilds(req.tenant, req.body, req.user.id, revisions)),
  );
  scoped.get('/recipes/:id/content-refresh', (req, res) =>
    res.json(service.view(req.tenant, req.params.id)),
  );
}
