// Risk insight from free public feeds: CISA's Known Exploited Vulnerabilities catalogue, the NVD CVE
// API and endoflife.date. Nothing is sent to those services except product identities and CPE names;
// no customer, device or tenant data leaves the console. The feeds are off until an administrator
// enables them, and a product without a curated identity is reported as not assessed, never guessed.
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { compareVersions, nextRing } from './domain.js';
import { classifyDeploymentVersions } from './assignment-evidence.js';
import { publicationInDirectory, reviewedDirectory } from './write-gate.js';
import { mspUser, canAccess } from './msp.js';
import { campaignSchema } from './msp-management.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const hour = 3600000,
  day = 86400000;
const KEV_URL =
  'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
const EOL_URL = (slug) => `https://endoflife.date/api/v1/products/${encodeURIComponent(slug)}`;
const feedSchemaVersion = 2;
const NVD_URL = (cpe, startIndex) =>
  `https://services.nvd.nist.gov/rest/json/cves/2.0?virtualMatchString=${encodeURIComponent(cpe)}&resultsPerPage=2000&startIndex=${startIndex}`;

export const riskConfigSchema = z
  .object({
    enabled: z.boolean(),
    intervalHours: z.number().int().min(6).max(336).default(24),
    nvdApiKey: z.string().trim().max(100).optional(),
  })
  .strict();
export const defaultRiskConfig = { enabled: false, intervalHours: 24 };
export const normalise = (value) =>
  String(value || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[®™]/g, '')
    .trim();
export const productKey = (publisher, name) => `${normalise(publisher)}|${normalise(name)}`;
const keyHash = (key) => createHash('sha256').update(key).digest('hex');
const profilePriority = (recipe) =>
  recipe.isDefaultProfile === true ? 0 : recipe.isDefaultProfile === false ? 2 : 1;
const identitySchema = z
  .object({
    label: z.string().trim().min(1).max(200),
    cpe: z.string().max(300).optional(),
    eol: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,99}$/)
      .optional(),
    kev: z
      .array(z.tuple([z.string().trim().min(1).max(160), z.string().trim().min(1).max(160)]))
      .max(10)
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const parts = cpeParts(value.cpe);
    if (
      value.cpe &&
      (parts.length !== 5 ||
        parts[0] !== 'cpe' ||
        parts[1] !== '2.3' ||
        !['a', 'h', 'o'].includes(parts[2]) ||
        parts.slice(3).some((p) => !p || /[\s*?]/.test(p) || p === '-'))
    )
      ctx.addIssue({
        code: 'custom',
        message:
          'Use a product CPE such as cpe:2.3:a:vendor:product, without a version or wildcards',
      });
    if (!value.cpe && !value.eol && !value.kev?.length)
      ctx.addIssue({
        code: 'custom',
        message: 'Choose at least one NVD, CISA or support identity',
      });
  });
const mappingSchema = z.object({
  key: z.string().min(1).max(2200),
  identity: identitySchema.nullable(),
  expectedUpdatedAt: z.string().nullable(),
  confirm: z.literal(true),
});
const remediationSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('update-now'),
      revision: z.string().length(64).optional(),
      publication: z
        .object({
          buildId: z.string().min(1).max(200),
          updatesOnly: z.boolean(),
          overrideId: z.string().min(1).max(200).optional(),
          allowDuplicate: z.boolean().optional(),
          confirm: z.literal(true),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('accelerate-ring'),
      approval: z
        .object({
          rolloutId: z.string().min(1).max(200),
          index: z.number().int().min(0).max(9),
          expectedUpdatedAt: z.string(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({ action: z.literal('onboard'), recipe: z.record(z.string(), z.unknown()).optional() })
    .strict(),
  z
    .object({
      action: z.literal('emergency-msp-campaign'),
      campaign: campaignSchema.optional(),
    })
    .strict(),
]);

// CISA publishes one row per exploited vulnerability, with the vendor and product it affects.
export function kevIndex(feed) {
  const products = {};
  for (const row of feed?.vulnerabilities || []) {
    const key = `${normalise(row.vendorProject)}|${normalise(row.product)}`;
    (products[key] ||= []).push({
      cve: row.cveID,
      name: row.vulnerabilityName,
      addedAt: row.dateAdded,
      dueAt: row.dueDate,
      ransomware: normalise(row.knownRansomwareCampaignUse) === 'known',
    });
  }
  return {
    products,
    count: (feed?.vulnerabilities || []).length,
    released: feed?.dateReleased || null,
  };
}
// endoflife.date describes support per release cycle; the installed version names its cycle by prefix.
export function eolStatus(cycles, version, now) {
  if (!version || !cycles?.length) return null;
  const parts = String(version)
    .split(/[^0-9A-Za-z]+/)
    .filter(Boolean);
  const candidates = cycles.filter((c) => {
    const name = String(c.cycle);
    return (
      version === name ||
      parts.join('.').startsWith(name + '.') ||
      parts[0] === name ||
      `${parts[0]}.${parts[1]}` === name
    );
  });
  const cycle = candidates.sort((a, b) => String(b.cycle).length - String(a.cycle).length)[0];
  if (!cycle) return null;
  const eol = cycle.eol === true ? 'ended' : cycle.eol === false ? null : cycle.eol || null;
  const ended = eol === 'ended' || (eol && Date.parse(eol) <= now);
  return {
    cycle: String(cycle.cycle),
    eolAt: eol === 'ended' ? null : eol,
    ended: !!ended,
    latest: cycle.latest || null,
    lts: !!cycle.lts,
    endingWithin: eol && eol !== 'ended' && !ended && Date.parse(eol) - now < 90 * day ? eol : null,
  };
}
// NVD records the version ranges each CVE applies to, so only matching versions are reported.
export function applicableCves(cves, version) {
  if (!version) return [];
  return (cves || []).filter((cve) => cve.ranges?.some((r) => includesVersion(r, version)));
}

function includesVersion(range, version) {
  if (range.any) return true;
  if (range.exact) return compareVersions(version, range.exact) === 0;
  if (range.startIncluding && compareVersions(version, range.startIncluding) < 0) return false;
  if (range.startExcluding && compareVersions(version, range.startExcluding) <= 0) return false;
  if (range.endIncluding && compareVersions(version, range.endIncluding) > 0) return false;
  if (range.endExcluding && compareVersions(version, range.endExcluding) >= 0) return false;
  return !!(
    range.startIncluding ||
    range.startExcluding ||
    range.endIncluding ||
    range.endExcluding
  );
}

// NVD lists some old entries against a product without any version. They match every release ever
// published, so no update can clear them. A recent one can still be a flaw without a fix yet.
const unversionedMaxAge = 365 * day;
function versionSpecific(cve, version, now) {
  return (
    cve.ranges.some((range) => !range.any && includesVersion(range, version)) ||
    !(now - Date.parse(cve.published) > unversionedMaxAge)
  );
}

function describeCve(cve, version) {
  const affected = cve.ranges.filter((range) => includesVersion(range, version));
  const bound = affected[0]?.endExcluding;
  return bound &&
    affected.every(
      (range) => !range.any && !range.exact && !range.endIncluding && range.endExcluding === bound,
    )
    ? { ...cve, affectedBefore: bound }
    : cve;
}

// NVD knows versions above the newest one the update source offers: the source lags or is abandoned.
const sourceLagAllowance = 14 * day;
function affectedBeyond(cves, deployed, vendor, now) {
  const found = [];
  for (const cve of cves) {
    if (!((cve.score ?? 0) >= 7)) continue;
    for (const range of cve.ranges) {
      const end = !range.any && !range.exact && (range.endExcluding || range.endIncluding);
      if (end && includesVersion(range, deployed) && compareVersions(end, vendor) > 0)
        found.push({ cve, end });
    }
  }
  if (!found.length) return null;
  return {
    version: found.map((row) => row.end).sort((a, b) => compareVersions(b, a))[0],
    overdue: found.some(({ cve }) => !(now - Date.parse(cve.published) <= sourceLagAllowance)),
  };
}

function federalDueDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
    ? value
    : null;
}
// CPE fields can contain escaped punctuation, including colons. Retain the product identity when
// reading version ranges: a CVE may describe several products with different fixed versions.
function cpeParts(value) {
  const parts = [];
  let field = '';
  for (let i = 0; i < String(value || '').length; i++) {
    const c = value[i];
    if (c === '\\' && i + 1 < value.length) field += value[++i];
    else if (c === ':') {
      parts.push(field);
      field = '';
    } else field += c;
  }
  parts.push(field);
  return parts;
}
function* cpeMatches(node) {
  if (node.negate) return;
  yield* node.cpeMatch || [];
  for (const child of [...(node.nodes || []), ...(node.children || [])]) yield* cpeMatches(child);
}
export function parseNvd(json, cpe) {
  const identity = cpeParts(cpe).slice(0, 5).map(normalise);
  if (identity.length !== 5 || identity[0] !== 'cpe' || identity[1] !== '2.3')
    throw Error('A product CPE is required to parse NVD results');
  const cves = [];
  for (const item of json?.vulnerabilities || []) {
    const cve = item.cve;
    if (!cve?.id || cve.vulnStatus === 'Rejected') continue;
    const metric = [
      cve.metrics?.cvssMetricV31,
      cve.metrics?.cvssMetricV30,
      cve.metrics?.cvssMetricV2,
    ].find((m) => m?.length)?.[0];
    const ranges = [];
    for (const config of cve.configurations || [])
      for (const match of cpeMatches(config)) {
        const parts = cpeParts(match.criteria);
        if (
          match.vulnerable !== true ||
          parts.length < 6 ||
          identity.some((part, index) => part !== normalise(parts[index]))
        )
          continue;
        const range = {
          startIncluding: match.versionStartIncluding || null,
          startExcluding: match.versionStartExcluding || null,
          endIncluding: match.versionEndIncluding || null,
          endExcluding: match.versionEndExcluding || null,
          exact: !['*', '-'].includes(parts[5]) ? parts[5] : null,
        };
        range.any = parts[5] === '*' && !Object.values(range).some(Boolean);
        if (range.any || Object.values(range).some(Boolean)) ranges.push(range);
      }
    if (!ranges.length) continue;
    cves.push({
      id: cve.id,
      published: cve.published || null,
      severity: metric?.cvssData?.baseSeverity || metric?.baseSeverity || null,
      score:
        Number.isFinite(metric?.cvssData?.baseScore) &&
        metric.cvssData.baseScore >= 0 &&
        metric.cvssData.baseScore <= 10
          ? metric.cvssData.baseScore
          : null,
      description: String((cve.descriptions || []).find((d) => d.lang === 'en')?.value || '').slice(
        0,
        300,
      ),
      ranges,
    });
  }
  return cves.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

export class RiskInsight {
  constructor(
    store,
    {
      fetch = globalThis.fetch,
      now = store.now,
      sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      mapPath = new URL('../catalog/risk-map.json', import.meta.url),
      map = null,
    } = {},
  ) {
    this.store = store;
    this.fetch = fetch;
    this.now = now;
    this.sleep = sleep;
    const catalogue = map ? { products: map } : JSON.parse(readFileSync(mapPath, 'utf8'));
    this.map = catalogue.products;
    this.publisherAliases = catalogue.publisherAliases || {};
    this.aliases = new Map();
    for (const [id, entry] of Object.entries(this.map))
      for (const alias of entry.aliases || [])
        this.aliases.set(id.split('|')[0] + '|' + normalise(alias), entry);
    this.running = false;
    this.nextNvdRequestAt = 0;
    this.assessmentFeeds = new Map();
    this.assessmentFeedBytes = 0;
    this.assessmentFeedRevision = '';
  }
  config() {
    const row = this.store.get('riskConfig', 'global');
    return {
      ...defaultRiskConfig,
      ...(row
        ? { enabled: !!row.enabled, intervalHours: row.intervalHours, nvdApiKey: row.nvdApiKey }
        : {}),
    };
  }
  save(input, actor) {
    const data = riskConfigSchema.parse(input);
    if (data.nvdApiKey === undefined) data.nvdApiKey = this.config().nvdApiKey;
    const value = this.store.put('riskConfig', { id: 'global', ...data });
    this.store.audit(actor, '', 'risk.config.saved', {
      enabled: data.enabled,
      intervalHours: data.intervalHours,
      nvdApiKey: data.nvdApiKey ? 'set' : 'none',
    });
    return { ...this.view(), saved: value.updatedAt };
  }
  // Display names often repeat the publisher ("Google Chrome") or carry a suffix ("Firefox (x64)"),
  // so a few forms of the same name are tried before a product is called unassessed.
  identity(recipe, context) {
    const key = productKey(recipe.publisher, recipe.name),
      tenant =
        context?.tenant || (recipe.tenantId ? this.store.get('tenant', recipe.tenantId) : null);
    const override = context
      ? context.mappings.get(key)
      : recipe.tenantId
        ? this.store.get('riskMapping', `${recipe.tenantId}:${keyHash(key)}`, recipe.tenantId)
        : null;
    if (override && (override.directoryId || '') === (tenant?.directoryId || ''))
      return {
        key,
        ...override.identity,
        mappingSource: 'customer',
        mappingUpdatedAt: override.updatedAt,
      };
    const global = context?.globalMappings
      ? context.globalMappings.get(key)
      : this.store.get('riskMapping', `global:${keyHash(key)}`, '');
    if (global)
      return {
        key,
        ...global.identity,
        mappingSource: 'global',
        mappingUpdatedAt: global.updatedAt,
      };
    const observed = this.catalogueIdentity(recipe, key);
    if (observed.unmapped && recipe.boundProfile) {
      const bound = this.identity(recipe.boundProfile, context);
      if (!bound.unmapped) return { ...bound, key, mappingSource: null, mappingUpdatedAt: null };
    }
    return observed;
  }
  catalogueIdentity(recipe, key = productKey(recipe.publisher, recipe.name)) {
    const originalPublisher = normalise(recipe.publisher);
    const simplePublisher = originalPublisher
      .replace(
        /(?:[,\s]+(?:inc\.?|incorporated|corporation|corp\.?|llc|ltd\.?|limited|gmbh))+$/g,
        '',
      )
      .trim();
    const publisher =
      this.publisherAliases[originalPublisher] ||
      this.publisherAliases[simplePublisher] ||
      simplePublisher;
    const name = normalise(recipe.name).replace(/\\([.()+-])/g, '$1');
    const plain = name.replace(/\s*\(.*\)\s*$/, '').trim();
    const short =
      publisher && plain.startsWith(publisher + ' ') ? plain.slice(publisher.length + 1) : plain;
    for (const candidate of [name, plain, short]) {
      const entry =
        this.map[`${originalPublisher}|${candidate}`] ||
        this.map[`${publisher}|${candidate}`] ||
        this.aliases.get(publisher + '|' + candidate);
      if (entry) return { key, ...entry, mappingSource: 'catalogue', mappingUpdatedAt: null };
    }
    return { key, label: recipe.name, unmapped: true };
  }
  deploymentVersionStates(tenant, inventory, recipes = undefined) {
    const publications = this.store.all('publication', tenant.id);
    const { members, versionFor } = classifyDeploymentVersions(this.store, tenant, this.now(), {
      publications,
      inventory,
      recipes,
    });
    const currentPubs = [];
    const previousPubs = [];
    const liveRecipeIds = new Set();
    const rosterIds = new Set(
      inventory?.directoryId === tenant.directoryId
        ? (inventory.apps || []).map((app) => app.id)
        : [],
    );
    for (const { binding: pub, facts, assigned } of members.values()) {
      if (pub.obsoleteCopy || !['current', 'superseded'].includes(facts.versionStatus)) continue;
      if (pub.bindingKind === 'publication') {
        (facts.isCurrent ? currentPubs : previousPubs).push({ pub, assigned });
        liveRecipeIds.add(pub.recipeId);
      } else if (rosterIds.has(pub.appId)) liveRecipeIds.add(pub.recipeId);
    }
    // Keep incomplete uploads out of exposure when an inventory still lists them.
    const unavailableUploads = new Set(
      publications
        .filter(
          (pub) =>
            pub.appId &&
            publicationInDirectory(tenant, pub) &&
            (pub.obsoleteCopy || ['pending', 'failed'].includes(pub.configurationStatus)) &&
            (!members.has(pub.appId) || members.get(pub.appId).binding.obsoleteCopy),
        )
        .map((pub) => pub.appId),
    );
    return { currentPubs, previousPubs, liveRecipeIds, members, versionFor, unavailableUploads };
  }

  // Package records and both Intune inventories are observations, regardless of who packaged an app.
  // Installed versions remain separate; finding a newer publication never hides an installed version.
  // Superseded Intune publications are excluded by default and included only when requested.
  observations(tenantId, { recipeLinked = false, current = true, includePrevious = false } = {}) {
    const withPrevious = includePrevious || current === false;
    const tenants = tenantId
        ? [this.store.get('tenant', tenantId)].filter(Boolean)
        : this.store.all('tenant'),
      currentRows = new Map(),
      previousRows = new Map();
    const nameFor = (app) => {
      let name = String(app.name || '');
      if (app.version) {
        const version = String(app.version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        name = name.replace(new RegExp('(?:\\s+|\\s*[-(]\\s*)' + version + '\\)?$', 'i'), '');
      }
      return name;
    };
    const addTo = (
      target,
      tenant,
      app,
      source,
      recipeId = null,
      boundProfile = null,
      { superseded = false, assigned = null } = {},
    ) => {
      if (!app.name || (recipeLinked && !recipeId)) return;
      const name = nameFor(app);
      const key = productKey(app.publisher, name),
        id = JSON.stringify([tenant.id, key, app.version || null]);
      if (superseded && currentRows.has(id)) return;
      const row = target.get(id) || {
        tenantId: tenant.id,
        key,
        name,
        publisher: app.publisher || '',
        version: app.version || null,
        recipeId,
        sources: [],
        observedAt: app.observedAt || null,
        softwareObservedAt: null,
        deviceCount: null,
        superseded,
        assigned: null,
        appIds: [],
      };
      if (boundProfile && !row.boundProfile) {
        row.recipeId = recipeId;
        row.boundProfile = boundProfile;
      } else if (!row.recipeId && recipeId) row.recipeId = recipeId;
      if (!row.sources.includes(source)) row.sources.push(source);
      if (app.intuneAppId && !row.appIds.includes(app.intuneAppId))
        row.appIds.push(app.intuneAppId);
      if (assigned === true) row.assigned = true;
      else if (assigned === false && row.assigned === null) row.assigned = false;
      if (source === 'Installed software') row.softwareObservedAt = app.observedAt || null;
      if (
        source === 'Installed software' &&
        Number.isSafeInteger(app.deviceCount) &&
        app.deviceCount >= 0
      )
        row.deviceCount = Math.max(row.deviceCount ?? 0, app.deviceCount);
      if (app.observedAt && (!row.observedAt || app.observedAt > row.observedAt))
        row.observedAt = app.observedAt;
      target.set(id, row);
    };
    for (const tenant of tenants) {
      const recipes = this.store
          .all('recipe', tenant.id)
          .sort(
            (a, b) =>
              profilePriority(a) - profilePriority(b) || String(a.id).localeCompare(String(b.id)),
          ),
        links = new Map(),
        identities = new Map(),
        owned = new Map(),
        identityKey = (r) => (r.unmapped ? null : JSON.stringify([r.cpe, r.eol, r.kev]));
      for (const recipe of recipes) {
        const key = productKey(recipe.publisher, recipe.name),
          identity = identityKey(this.catalogueIdentity(recipe));
        owned.set(recipe.id, { key, identity, recipe });
        if (!links.has(key)) links.set(key, recipe.id);
        if (identity && !identities.has(identity)) identities.set(identity, recipe.id);
      }
      const linked = (app, infer = true) => {
        const assigned = owned.get(app.recipeId);
        if (!assigned && !infer) return null;
        const name = nameFor(app),
          key = productKey(app.publisher, name);
        if (assigned?.key === key) return app.recipeId;
        const identity = identityKey(this.catalogueIdentity({ ...app, name }));
        if (identity && assigned?.identity === identity) return app.recipeId;
        return infer ? links.get(key) || identities.get(identity) || null : null;
      };
      if (recipeLinked && !recipes.length) continue;
      const inventory = this.store.get('inventory', tenant.id, tenant.id);
      const recipesById = new Map(recipes.map((recipe) => [recipe.id, recipe]));
      const versionState = this.deploymentVersionStates(tenant, inventory, recipesById);
      for (const { pub, assigned } of versionState.currentPubs) {
        const recipe = owned.get(pub.recipeId)?.recipe;
        if (!recipe) continue;
        addTo(
          currentRows,
          tenant,
          {
            ...recipe,
            version: pub.version,
            observedAt: pub.createdAt,
            intuneAppId: pub.appId,
          },
          'Packaged here',
          recipe.id,
          null,
          { superseded: false, assigned },
        );
      }
      for (const recipe of recipes)
        if (!versionState.liveRecipeIds.has(recipe.id))
          addTo(currentRows, tenant, { ...recipe, version: null }, 'Package recipe', recipe.id);

      const previousInventoryApps = [];
      if (tenant.directoryId && inventory?.directoryId === tenant.directoryId) {
        const observeIntuneApp = (target, app, boundProfile = null, meta = {}) =>
          addTo(
            target,
            tenant,
            { ...app, observedAt: inventory.checkedAt, intuneAppId: app.id },
            'Intune apps',
            boundProfile?.id || linked(app, recipeLinked),
            boundProfile,
            meta,
          );
        // Inventory records recipe IDs from the customer's publication or deployment link.
        for (const app of [...(inventory.apps || []), ...(inventory.catalogApps || [])]) {
          const status = versionState.versionFor(app.id).versionStatus;
          if (
            status === 'removed' ||
            status === 'unassigned' ||
            versionState.unavailableUploads.has(app.id)
          )
            continue;
          const member = versionState.members.get(app.id);
          const boundProfile = owned.get(member?.binding.recipeId || app.recipeId)?.recipe;
          const appAssigned = member
            ? member.assigned
            : app.assignmentKnown
              ? !!app.assigned
              : null;
          if (status === 'superseded') {
            previousInventoryApps.push({ app, boundProfile, appAssigned });
            continue;
          }
          observeIntuneApp(currentRows, app, boundProfile, { assigned: appAssigned });
        }
      }
      const software = this.store.get('softwareDiscoverySnapshot', tenant.id, tenant.id);
      if (tenant.directoryId && software?.directoryId === tenant.directoryId)
        for (const app of software.apps || [])
          addTo(
            currentRows,
            tenant,
            { ...app, observedAt: software.checkedAt },
            'Installed software',
            linked(app),
            null,
            { superseded: false },
          );

      if (withPrevious) {
        for (const { pub, assigned } of versionState.previousPubs) {
          const recipe = owned.get(pub.recipeId)?.recipe;
          if (!recipe) continue;
          addTo(
            previousRows,
            tenant,
            { ...recipe, version: pub.version, observedAt: pub.createdAt },
            'Packaged here',
            recipe.id,
            null,
            { superseded: true, assigned },
          );
        }
        for (const { app, boundProfile, appAssigned } of previousInventoryApps)
          addTo(
            previousRows,
            tenant,
            { ...app, observedAt: inventory.checkedAt },
            'Intune apps',
            boundProfile?.id || linked(app, recipeLinked),
            boundProfile,
            { superseded: true, assigned: appAssigned },
          );
      }
    }
    return withPrevious
      ? [...currentRows.values(), ...previousRows.values()]
      : [...currentRows.values()];
  }
  products(tenantId) {
    return this.productsForObservations(this.observations(tenantId));
  }
  productsForObservations(observations) {
    const seen = new Map();
    for (const recipe of observations) {
      const identity = this.identity(recipe);
      // A customer mapping must not be replaced by another customer's mapping of the same name.
      const id = JSON.stringify([identity.key, identity.cpe, identity.eol, identity.kev]);
      if (!seen.has(id))
        seen.set(id, { ...identity, name: recipe.name, publisher: recipe.publisher, recipes: [] });
      seen.get(id).recipes.push(recipe.recipeId || recipe.key);
    }
    return [...seen.values()];
  }
  mappingChoices() {
    const choices = new Map();
    for (const [id, value] of Object.entries(this.map)) {
      const key = JSON.stringify([value.cpe, value.eol, value.kev]);
      if (!choices.has(key)) choices.set(key, { id, ...value });
    }
    return [...choices.values()].sort((a, b) => a.label.localeCompare(b.label));
  }
  saveMapping(tenant, input, actor) {
    const data = mappingSchema
      .extend({ expectedDirectoryId: z.string().max(200) })
      .strict()
      .parse(input);
    if (data.expectedDirectoryId !== (tenant.directoryId || ''))
      fail('Customer connection changed. Review the mapping again.');
    if (!this.observations(tenant.id, { includePrevious: true }).some((o) => o.key === data.key))
      fail('Product not found in this customer', 404);
    const id = `${tenant.id}:${keyHash(data.key)}`,
      old = this.store.get('riskMapping', id, tenant.id);
    const current = old && (old.directoryId || '') === (tenant.directoryId || '') ? old : null;
    if ((current?.updatedAt || null) !== data.expectedUpdatedAt)
      fail('The product mapping changed. Reload and review it again.');
    if (data.identity)
      this.store.put('riskMapping', {
        id,
        tenantId: tenant.id,
        directoryId: tenant.directoryId || '',
        key: data.key,
        identity: data.identity,
      });
    else this.store.remove('riskMapping', id);
    this.store.audit(actor, tenant.id, 'risk.mapping.saved', {
      key: data.key,
      identity: data.identity,
    });
    // A reviewed new identity is looked up on the next enabled feed tick.
    this.store.remove('riskFeed', 'run');
    return this.view(tenant.id);
  }
  globalMappings() {
    return {
      choices: this.mappingChoices(),
      overrides: this.store.all('riskMapping', '').map(({ key, identity, updatedAt }) => ({
        key,
        identity,
        updatedAt,
      })),
    };
  }
  saveGlobalMapping(input, actor) {
    const data = mappingSchema.strict().parse(input);
    const id = `global:${keyHash(data.key)}`;
    const old = this.store.get('riskMapping', id, '');
    if (
      !old &&
      !this.observations(undefined, { includePrevious: true }).some((row) => row.key === data.key)
    )
      fail('Product not found in the installation', 404);
    if ((old?.updatedAt || null) !== data.expectedUpdatedAt)
      fail('The global product mapping changed. Reload and review it again.');
    if (data.identity)
      this.store.put('riskMapping', { id, key: data.key, identity: data.identity });
    else this.store.remove('riskMapping', id);
    this.store.audit(actor, '', 'risk.global-mapping.saved', {
      key: data.key,
      identity: data.identity,
    });
    this.store.remove('riskFeed', 'run');
    return this.globalMappings();
  }
  feed(id) {
    return this.store.get('riskFeed', id);
  }
  assessedFeed(id) {
    const read = () => {
      const feed = this.feed(id);
      return feed?.schemaVersion === feedSchemaVersion ? feed : null;
    };
    if (this.store.db.isTransaction) return read();
    const revision = this.store.revisions(['riskFeed']);
    if (this.assessmentFeedRevision !== revision) {
      this.assessmentFeeds.clear();
      this.assessmentFeedBytes = 0;
      this.assessmentFeedRevision = revision;
    }
    const cache = this.assessmentFeeds;
    const cached = cache.get(id);
    if (cached) {
      cache.delete(id);
      cache.set(id, cached);
      return cached.feed;
    }
    const feed = read();
    const bytes = feed
      ? Number(
          this.store
            .prepare(
              "SELECT length(CAST(body AS BLOB)) AS bytes FROM records WHERE kind='riskFeed' AND id=?",
            )
            .get(id)?.bytes || 0,
        )
      : 0;
    const limit = 8 * 1024 * 1024;
    if (bytes <= limit) {
      while (cache.size >= 32 || this.assessmentFeedBytes + bytes > limit) {
        const first = cache.keys().next().value;
        this.assessmentFeedBytes -= cache.get(first).bytes;
        cache.delete(first);
      }
      cache.set(id, { feed, bytes });
      this.assessmentFeedBytes += bytes;
    }
    return feed;
  }
  async json(url, { timeout = 30000, limit = 8388608, headers = {} } = {}) {
    const response = await this.fetch(url, {
      signal: AbortSignal.timeout(timeout),
      redirect: 'error',
      headers: { accept: 'application/json', ...headers },
    });
    if (!response.ok) {
      const retryAfter = response.headers?.get('retry-after');
      const retryAfterMs = retryAfter
        ? Math.max(
            0,
            /^\d+$/.test(retryAfter)
              ? Number(retryAfter) * 1000
              : Date.parse(retryAfter) - this.now(),
          )
        : 0;
      await response.body?.cancel();
      throw Object.assign(Error(`${new URL(url).host} returned HTTP ${response.status}`), {
        status: response.status,
        retryAfterMs: Number.isFinite(retryAfterMs) ? retryAfterMs : 0,
      });
    }
    const text = await response.text();
    if (text.length > limit)
      fail(`${new URL(url).host} returned more than ${Math.round(limit / 1048576)} MB`, 502);
    return JSON.parse(text);
  }
  async refreshFeed(id, url, parse, headers) {
    try {
      const value =
        typeof url === 'function' ? await url() : parse(await this.json(url, { headers }));
      return this.store.put('riskFeed', {
        id,
        schemaVersion: feedSchemaVersion,
        fetchedAt: new Date(this.now()).toISOString(),
        error: null,
        ...value,
      });
    } catch (error) {
      const old = this.feed(id);
      this.store.put('riskFeed', {
        ...old,
        id,
        error: String(error.message).slice(0, 300),
        failedAt: new Date(this.now()).toISOString(),
      });
      throw error;
    }
  }
  async nvdPage(cpe, startIndex, apiKey) {
    // Keep requests below NVD's 5/30s public or 50/30s keyed allowance, across products and pages.
    const spacing = apiKey ? 650 : 6500;
    for (let attempt = 0; attempt < 3; attempt++) {
      const wait = this.nextNvdRequestAt - this.now();
      if (wait > 120000)
        throw Error(
          'NVD requested a longer cooldown; retry after ' +
            new Date(this.nextNvdRequestAt).toISOString(),
        );
      if (wait > 0) await this.sleep(wait);
      this.nextNvdRequestAt = this.now() + spacing;
      try {
        return await this.json(NVD_URL(cpe, startIndex), {
          headers: apiKey ? { apiKey } : {},
          limit: 32 * 1048576,
        });
      } catch (error) {
        if (![429, 503].includes(error.status)) throw error;
        const delay = Math.max(spacing, error.retryAfterMs || 30000 * 2 ** attempt);
        this.nextNvdRequestAt = this.now() + delay;
        if (attempt === 2 || delay > 120000) throw error;
      }
    }
  }
  async nvdFeed(cpe, apiKey) {
    let startIndex = 0,
      totalResults = null,
      pages = 0;
    const ids = new Set(),
      cves = [];
    do {
      if (pages >= 50)
        throw Error('NVD pagination exceeded 50 pages; the previous complete feed was kept');
      const page = await this.nvdPage(cpe, startIndex, apiKey),
        rows = page.vulnerabilities;
      if (
        !Array.isArray(rows) ||
        !Number.isSafeInteger(page.totalResults) ||
        page.totalResults < 0 ||
        page.startIndex !== startIndex ||
        !Number.isSafeInteger(page.resultsPerPage) ||
        page.resultsPerPage < 0 ||
        rows.length > page.resultsPerPage ||
        startIndex + rows.length > page.totalResults ||
        (!rows.length && startIndex < page.totalResults)
      )
        throw Error(
          'NVD returned an incomplete or invalid page; the previous complete feed was kept',
        );
      if (totalResults !== null && totalResults !== page.totalResults)
        throw Error('NVD results changed during pagination; retry the refresh');
      totalResults = page.totalResults;
      for (const row of rows) {
        if (!row.cve?.id || ids.has(row.cve.id))
          throw Error('NVD returned missing or repeated CVE IDs; retry the refresh');
        ids.add(row.cve.id);
      }
      cves.push(...parseNvd(page, cpe));
      pages++;
      startIndex += rows.length;
    } while (startIndex < totalResults);
    return {
      cves: cves.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)),
      totalResults,
      pages,
      complete: true,
    };
  }
  due(id, intervalMs) {
    const at = Date.parse(this.assessedFeed(id)?.fetchedAt || 0);
    return !at || this.now() - at >= intervalMs;
  }
  async refresh({ force = false } = {}) {
    if (this.running) return { skipped: 'A refresh is already running' };
    const config = this.config();
    if (!config.enabled && !force) return { skipped: 'Risk feeds are off' };
    this.running = true;
    const interval = config.intervalHours * hour,
      result = { kev: null, eol: 0, nvd: 0, errors: [] };
    try {
      if (force || this.due('kev', interval))
        try {
          result.kev = (await this.refreshFeed('kev', KEV_URL, (feed) => kevIndex(feed))).count;
        } catch (error) {
          result.errors.push('CISA KEV: ' + error.message);
        }
      const products = this.products().filter((p) => !p.unmapped),
        visited = new Set();
      for (const product of products) {
        if (
          product.eol &&
          !visited.has('eol:' + product.eol) &&
          (force || this.due('eol:' + product.eol, interval))
        ) {
          visited.add('eol:' + product.eol);
          try {
            await this.refreshFeed('eol:' + product.eol, EOL_URL(product.eol), (json) => ({
              cycles: (json?.result?.releases || json?.releases || json || [])
                .map((r) => ({
                  cycle: r.name ?? r.cycle,
                  eol: r.eolFrom ?? r.eol ?? r.isEol,
                  latest: r.latest?.name || r.latest || null,
                  lts: !!(r.isLts ?? r.lts),
                }))
                .filter((c) => c.cycle !== undefined),
            }));
            result.eol++;
          } catch (error) {
            result.errors.push(`endoflife.date ${product.eol}: ${error.message}`);
          }
        }
        if (
          product.cpe &&
          !visited.has('nvd:' + product.cpe) &&
          (force || this.due('nvd:' + product.cpe, interval))
        ) {
          visited.add('nvd:' + product.cpe);
          try {
            await this.refreshFeed('nvd:' + product.cpe, () =>
              this.nvdFeed(product.cpe, config.nvdApiKey),
            );
            result.nvd++;
          } catch (error) {
            result.errors.push(`NVD ${product.cpe}: ${error.message}`);
          }
        }
      }
      this.store.put('riskRun', { id: 'last', at: new Date(this.now()).toISOString(), ...result });
      return result;
    } finally {
      this.running = false;
    }
  }
  async tick() {
    const config = this.config();
    if (!config.enabled || this.running || !this.due('run', config.intervalHours * hour)) return;
    const run = this.feed('run');
    if (run?.retryAt > this.now()) return;
    this.store.put('riskFeed', {
      ...run,
      id: 'run',
      schemaVersion: feedSchemaVersion,
      retryAt: this.now() + hour,
    });
    const result = await this.refresh();
    if (!result.skipped)
      this.store.put('riskFeed', {
        id: 'run',
        schemaVersion: feedSchemaVersion,
        fetchedAt: new Date(this.now()).toISOString(),
        retryAt: 0,
      });
  }
  // What is known about the versions this customer actually has, with the source of every statement.
  findings(tenantId, options = {}) {
    return this.findingsForObservations(tenantId, this.observations(tenantId, options));
  }
  findingsForObservations(tenantId, observations) {
    const now = this.now(),
      today = new Date(now).toISOString().slice(0, 10),
      config = this.config(),
      kev = this.assessedFeed('kev'),
      findings = [],
      tenant = this.store.get('tenant', tenantId),
      rollouts = tenant?.directoryId ? this.store.all('rollout', tenantId) : [],
      context = {
        tenant,
        globalMappings: new Map(this.store.all('riskMapping', '').map((r) => [r.key, r])),
        mappings: new Map(
          this.store
            .all('riskMapping', tenantId)
            .filter((r) => (r.directoryId || '') === (tenant?.directoryId || ''))
            .map((r) => [r.key, r]),
        ),
      };
    for (const recipe of observations) {
      const identity = this.identity(recipe, context);
      const deployed = recipe.version;
      const vendor = recipe.recipeId
        ? this.store.get('release', `${tenantId}:${recipe.recipeId}`, tenantId)?.version || null
        : null;
      const superseded = !!recipe.superseded;
      const softwareAt = Date.parse(recipe.softwareObservedAt);
      const entry = {
        id: keyHash(JSON.stringify([tenantId, tenant?.directoryId || null, recipe.key, deployed])),
        recipeId: recipe.recipeId,
        key: identity.key,
        publisher: recipe.publisher,
        sources: recipe.sources,
        appIds: recipe.appIds || [],
        observedAt: recipe.observedAt,
        softwareObservedAt: recipe.softwareObservedAt,
        softwareInventoryStale: Number.isFinite(softwareAt) ? now - softwareAt > day : null,
        deviceCount: recipe.deviceCount,
        application: recipe.name,
        product: identity.label,
        version: deployed,
        vendorVersion: vendor,
        assessed: !identity.unmapped && config.enabled,
        unmapped: !!identity.unmapped,
        mappingSource: identity.unmapped ? null : (identity.mappingSource ?? 'profile'),
        current: !superseded,
        superseded,
        versionStatus: superseded ? 'previous' : 'current',
        assigned: recipe.assigned ?? null,
        exploited: [],
        kevFederalDue: null,
        kevContext: [],
        kevVersionAssessed: false,
        cves: [],
        cveCount: 0,
        maxCvss: null,
        incompleteReasons: [],
        pendingRingApprovals: 0,
        support: null,
        affectedBeyondSource: null,
        severity: null,
      };
      if (identity.unmapped || !config.enabled) {
        entry.reason = identity.unmapped
          ? 'This product has no risk identity yet, so it is not assessed.'
          : 'Risk feeds are off.';
        findings.push(entry);
        continue;
      }
      const kevSeen = new Map();
      for (const [vendorName, product] of identity.kev || [])
        for (const item of kev?.products?.[`${normalise(vendorName)}|${normalise(product)}`] || [])
          if (!kevSeen.has(item.cve)) kevSeen.set(item.cve, item);
      entry.kevContext.push(...kevSeen.values());
      const nvd = identity.cpe ? this.assessedFeed('nvd:' + identity.cpe) : null;
      const applicable = applicableCves(nvd?.cves, deployed),
        ids = new Set(applicable.map((c) => c.id));
      entry.cveCount = applicable.length;
      entry.cves = applicable.slice(0, 20).map((cve) => describeCve(cve, deployed));
      entry.kevVersionAssessed = !!(deployed && identity.cpe && nvd?.complete);
      entry.exploited = entry.kevVersionAssessed
        ? [
            ...new Map(
              entry.kevContext.filter((c) => ids.has(c.cve)).map((c) => [c.cve, c]),
            ).values(),
          ].sort(
            (a, b) =>
              Number(!!b.ransomware) - Number(!!a.ransomware) ||
              String(a.dueAt || '9999-99-99').localeCompare(String(b.dueAt || '9999-99-99')) ||
              String(a.cve).localeCompare(String(b.cve)),
          )
        : [];
      const earliestDue = entry.exploited
        .map((item) => federalDueDate(item.dueAt))
        .filter(Boolean)
        .sort()[0];
      entry.exploited = entry.exploited.map((item) => {
        const due = federalDueDate(item.dueAt);
        return { ...item, dueOverdue: !!due && due < today };
      });
      if (earliestDue) entry.kevFederalDue = { date: earliestDue, overdue: earliestDue < today };
      const eol = identity.eol ? this.assessedFeed('eol:' + identity.eol) : null;
      const stale = (feed) =>
        !feed ||
        feed.error ||
        !feed.fetchedAt ||
        now - Date.parse(feed.fetchedAt) >= config.intervalHours * hour;
      const incompleteReasons = [];
      if (!deployed) incompleteReasons.push('missing-version');
      if (identity.kev?.length && stale(kev)) incompleteReasons.push('kev-stale');
      if (identity.cpe && nvd && !nvd.complete) incompleteReasons.push('nvd-incomplete');
      else if (identity.cpe && stale(nvd)) incompleteReasons.push('nvd-stale');
      if (identity.eol && stale(eol)) incompleteReasons.push('eol-stale');
      entry.incompleteReasons = incompleteReasons;
      entry.incomplete = incompleteReasons.length > 0;
      entry.support = eolStatus(eol?.cycles, deployed, now);
      const behind = deployed && vendor && compareVersions(vendor, deployed) > 0;
      const scores = (cves) => cves.map((c) => c.score ?? 0).sort((a, b) => b - a)[0] || 0;
      const worst = scores(applicable),
        worstForVersion = scores(applicable.filter((c) => versionSpecific(c, deployed, now)));
      entry.maxCvss = worst > 0 ? worst : null;
      entry.severity =
        entry.support?.ended || (entry.exploited.length && behind)
          ? 'critical'
          : entry.exploited.length || worstForVersion >= 7 || entry.support?.endingWithin
            ? 'warning'
            : entry.cves.length
              ? 'info'
              : null;
      entry.behind = !!behind;
      if (vendor && !behind)
        entry.affectedBeyondSource = affectedBeyond(applicable, deployed, vendor, now);
      entry.checkedAt =
        [kev?.fetchedAt, nvd?.fetchedAt, eol?.fetchedAt].filter(Boolean).sort().at(-1) || null;
      if (entry.severity && !superseded && tenant?.directoryId && entry.recipeId)
        entry.pendingRingApprovals = this.ringChoices(tenant, entry, rollouts).length;
      findings.push(entry);
    }
    return findings.sort(
      (a, b) =>
        Number(!!a.superseded) - Number(!!b.superseded) ||
        ['critical', 'warning', 'info', null].indexOf(a.severity) -
          ['critical', 'warning', 'info', null].indexOf(b.severity) ||
        (b.deviceCount ?? -1) - (a.deviceCount ?? -1) ||
        String(a.application).localeCompare(String(b.application)),
    );
  }
  notificationFindings(tenantId, findings = undefined) {
    const config = this.config();
    if (!config.enabled) return [];
    return (findings || this.findings(tenantId))
      .filter(
        (row) =>
          row.severity &&
          row.checkedAt &&
          this.now() - Date.parse(row.checkedAt) < config.intervalHours * hour,
      )
      .map((row) => ({
        ...row,
        notificationId: keyHash(
          JSON.stringify([
            row.id,
            row.cves.map((c) => c.id).sort(),
            row.exploited.map((c) => c.cve).sort(),
            row.support?.ended || row.support?.endingWithin || null,
          ]),
        ),
      }));
  }
  remediationFinding(tenant, id) {
    const row = this.findings(tenant.id).find((row) => row.id === id && row.severity);
    if (!row) fail('Risk finding not found in this customer', 404);
    return row;
  }
  ringChoices(tenant, finding, rollouts = this.store.all('rollout', tenant.id)) {
    if (!tenant.directoryId || !finding.recipeId || !finding.version) return [];
    return rollouts.flatMap((rollout) => {
      if (
        rollout.status !== 'active' ||
        rollout.recipeId !== finding.recipeId ||
        !rollout.version ||
        compareVersions(rollout.version, finding.version) <= 0
      )
        return [];
      const publication =
        rollout.publicationId && this.store.get('publication', rollout.publicationId, tenant.id);
      if (
        !publication ||
        publication.deletedAt ||
        !publicationInDirectory(tenant, publication) ||
        reviewedDirectory(tenant, rollout) !== tenant.directoryId ||
        publication.appId !== rollout.appId ||
        publication.recipeId !== rollout.recipeId
      )
        return [];
      const index = rollout.rings.findIndex((ring) => ring.status !== 'assigned');
      const ring = rollout.rings[index];
      if (
        !ring?.requireApproval ||
        ring.approvedAt ||
        nextRing(
          {
            ...rollout,
            rings: rollout.rings.map((r, i) => (i === index ? { ...r, approvedAt: 'review' } : r)),
          },
          this.now(),
        ) !== index
      )
        return [];
      return [
        {
          rolloutId: rollout.id,
          version: rollout.version,
          index,
          ring,
          expectedUpdatedAt: rollout.updatedAt,
        },
      ];
    });
  }
  view(tenantId, { includePrevious = false } = {}) {
    const config = this.config();
    const observations = this.observations(tenantId, { includePrevious: !!tenantId });
    const products = this.productsForObservations(observations.filter((row) => !row.superseded));
    const allFindings = tenantId ? this.findingsForObservations(tenantId, observations) : undefined;
    const currentFindings = allFindings ? allFindings.filter((f) => !f.superseded) : undefined;
    const previousFindings = allFindings ? allFindings.filter((f) => f.superseded) : undefined;
    const exposure = new Map();
    for (const row of currentFindings || []) {
      const current = exposure.get(row.key) || { deviceCount: null, versions: [], sources: [] };
      if (row.deviceCount !== null && row.deviceCount !== undefined)
        current.deviceCount = Math.max(current.deviceCount ?? 0, row.deviceCount);
      if (row.version && !current.versions.includes(row.version))
        current.versions.push(row.version);
      for (const source of row.sources || [])
        if (!current.sources.includes(source)) current.sources.push(source);
      exposure.set(row.key, current);
    }
    const feeds = [
      ...new Map(
        [
          {
            id: 'kev',
            label: 'CISA Known Exploited Vulnerabilities',
            ...summary(this.feed('kev')),
          },
          ...products
            .filter((p) => p.eol)
            .map((p) => ({
              id: 'eol:' + p.eol,
              label: `endoflife.date · ${p.label}`,
              ...summary(this.feed('eol:' + p.eol)),
            })),
          ...products
            .filter((p) => p.cpe)
            .map((p) => ({
              id: 'nvd:' + p.cpe,
              label: `NVD · ${p.label}`,
              ...summary(this.feed('nvd:' + p.cpe)),
            })),
        ].map((feed) => [feed.id, feed]),
      ).values(),
    ];
    const run = this.store.get('riskRun', 'last');
    // Run errors contain product identities too. Never return the installation-wide run to a scoped reader.
    const lastRun = tenantId
      ? run
        ? { at: run.at, errors: feeds.filter((f) => f.error).map((f) => `${f.label}: ${f.error}`) }
        : null
      : run;
    const unmappedCount = products.filter((p) => p.unmapped).length;
    return {
      enabled: config.enabled,
      intervalHours: config.intervalHours,
      refreshing: this.running,
      ...(tenantId
        ? { directoryId: this.store.get('tenant', tenantId)?.directoryId || '' }
        : { nvdApiKey: config.nvdApiKey ? 'set' : 'none' }),
      feeds,
      products: products.map((p) => {
        const stats = exposure.get(p.key);
        return {
          key: p.key,
          name: p.name,
          publisher: p.publisher,
          label: p.label,
          mapped: !p.unmapped,
          applications: p.recipes.length,
          ...(tenantId
            ? {
                deviceCount: stats?.deviceCount ?? null,
                versions: stats?.versions || [],
                sources: stats?.sources || [],
              }
            : {}),
          mappingSource: p.mappingSource || null,
          mappingUpdatedAt:
            tenantId && p.mappingSource === 'global' ? null : p.mappingUpdatedAt || null,
          identity: p.unmapped
            ? null
            : {
                label: p.label,
                ...(p.cpe ? { cpe: p.cpe } : {}),
                ...(p.eol ? { eol: p.eol } : {}),
                ...(p.kev ? { kev: p.kev } : {}),
              },
        };
      }),
      unmapped: unmappedCount,
      lastRun,
      findings: tenantId ? (includePrevious ? allFindings : currentFindings) : undefined,
      ...(tenantId
        ? {
            previousFindings,
            previousCount: previousFindings.length,
            summary: {
              total: currentFindings.length,
              mapped: currentFindings.filter((f) => !f.unmapped).length,
              unmapped: unmappedCount,
              withFindings: currentFindings.filter((f) => f.severity).length,
              critical: currentFindings.filter((f) => f.severity === 'critical').length,
              warning: currentFindings.filter((f) => f.severity === 'warning').length,
              info: currentFindings.filter((f) => f.severity === 'info').length,
              kev: currentFindings.filter((f) => f.exploited.length > 0).length,
              eol: currentFindings.filter((f) => !!f.support?.ended).length,
              endingSoon: currentFindings.filter((f) => !!f.support?.endingWithin).length,
              incomplete: currentFindings.filter((f) => !f.unmapped && f.incomplete).length,
              previous: previousFindings.length,
            },
          }
        : {}),
    };
  }
}
const summary = (feed) => ({
  fetchedAt: feed?.fetchedAt || null,
  error: feed?.error || null,
  entries: feed?.count ?? feed?.cves?.length ?? feed?.cycles?.length ?? 0,
});

export function registerRiskInsight(
  app,
  scoped,
  { riskInsight, adminOnly, mspOnly, revisions, worker, createRecipe, changeRollout, publishBuild },
) {
  scoped.get('/risk', (req, res) =>
    res.json(
      riskInsight.view(req.tenant.id, {
        includePrevious:
          req.query?.includePrevious === '1' || req.query?.includePrevious === 'true',
      }),
    ),
  );
  scoped.get('/risk/mappings', (_req, res) => res.json({ choices: riskInsight.mappingChoices() }));
  scoped.put('/risk/mapping', (req, res) =>
    res.json(riskInsight.saveMapping(req.tenant, req.body, req.user.id)),
  );
  scoped.post('/risk/findings/:id/remediation', async (req, res) => {
    const input = remediationSchema.parse(req.body);
    const { tenant, user } = req;
    if (input.action === 'emergency-msp-campaign' && !mspUser(user))
      fail('Your operator role does not allow this action', 403);
    const finding = riskInsight.remediationFinding(tenant, req.params.id);
    const { recipeId } = finding;
    if (input.action === 'update-now') {
      if (!recipeId || !finding.behind)
        fail('This finding needs a linked deployment profile with a newer discovered release.');
      if (input.publication) {
        if (input.revision) fail('Choose one reviewed update step per request.', 400);
        const { buildId, ...options } = input.publication;
        const build = riskInsight.store.get('build', buildId, tenant.id);
        if (!build || build.recipeId !== recipeId)
          fail('Build not found for this finding in this customer', 404);
        if (build.release?.version !== finding.vendorVersion)
          fail('Review a build of the latest discovered release for this finding.');
        const result = await publishBuild(tenant, buildId, options, user.id);
        return res.status(result.status).json(result.body);
      }
      const preview = revisions.rebuildPreview(tenant, recipeId);
      if (preview.version !== finding.vendorVersion)
        fail('The latest release changed. Review the finding again.');
      if (!input.revision) return res.json({ action: input.action, preview });
      return res
        .status(202)
        .json(
          revisions.rebuild(tenant, recipeId, { revision: input.revision }, user.id, 'operator'),
        );
    }
    if (input.action === 'accelerate-ring') {
      const choices = riskInsight.ringChoices(tenant, finding);
      if (!input.approval) return res.json({ action: input.action, choices });
      const approval = choices.find(
        (choice) =>
          choice.rolloutId === input.approval.rolloutId &&
          choice.index === input.approval.index &&
          choice.expectedUpdatedAt === input.approval.expectedUpdatedAt,
      );
      if (!approval)
        fail(
          'The pending ring changed or cannot yet advance. Review current targeting and health gates.',
        );
      return res.json(
        changeRollout(tenant, approval.rolloutId, 'approve', { index: approval.index }, user.id),
      );
    }
    if (input.action === 'onboard') {
      if (recipeId) fail('This finding already has a linked deployment profile.');
      if (!input.recipe)
        return res.json({
          action: input.action,
          application: finding.application,
          publisher: finding.publisher,
        });
      const { name, publisher } = input.recipe;
      if (
        typeof name !== 'string' ||
        typeof publisher !== 'string' ||
        productKey(publisher, name) !== finding.key
      )
        fail('Review a source recipe for the product identified in this finding.');
      const { recipe, reused } = await createRecipe(tenant, input.recipe, user.id);
      return res.status(reused ? 200 : 201).json(reused ? { ...recipe, reused } : recipe);
    }
    if (!input.campaign) return res.json({ action: input.action, customerId: tenant.id });
    if (!input.campaign.tenantIds.includes(tenant.id))
      fail('Include the customer that owns this finding in the emergency campaign.', 400);
    for (const id of input.campaign.tenantIds)
      if (!canAccess(user, id)) fail('Customer outside your access scope', 403);
    return res.json(await worker.mspManagement.preview(input.campaign, user.id));
  });
  app.get('/api/risk', adminOnly, (_req, res) => res.json(riskInsight.view()));
  app.get('/api/risk/mappings', mspOnly, (_req, res) => res.json(riskInsight.globalMappings()));
  app.put('/api/risk/mappings', mspOnly, (req, res) =>
    res.json(riskInsight.saveGlobalMapping(req.body, req.user.id)),
  );
  app.put('/api/risk', adminOnly, (req, res) => res.json(riskInsight.save(req.body, req.user.id)));
  app.post('/api/risk/refresh', adminOnly, (_req, res) => {
    const started = !riskInsight.running;
    if (started)
      riskInsight.refresh({ force: true }).catch((error) => {
        try {
          riskInsight.store.audit('risk-refresh', '', 'risk.refresh.failed', {
            error: error.message,
          });
        } catch {
          /* Service shutdown. */
        }
      });
    res.status(202).json({ started });
  });
}
