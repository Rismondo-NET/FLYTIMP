import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { resolve, join, basename } from 'node:path';
import {
  parsePortable,
  parsePortableInline,
  portableDiff,
  portableValidationResult,
} from '../server/portable-profiles.js';
import { parsePortableDesired } from '../server/desired-configuration.js';
import { parseDocument } from 'yaml';

const structured = (text) => {
  if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw Error('Document exceeds 2 MiB');
  const value = parseDocument(text, { schema: 'core', uniqueKeys: true, customTags: [] });
  if (value.errors.length || value.warnings.length) throw Error('Invalid JSON/YAML document');
  return value.toJS({ maxAliasCount: 0 });
};
const portable = (text) => {
  const value = structured(text);
  return value.kind === 'DeploymentProfile' ? parsePortable(value) : parsePortableDesired(value);
};

/** @param {ReturnType<typeof portable>} document
 * @returns {document is ReturnType<typeof parsePortable>} */
const isProfile = (document) => 'spec' in document;
const exitError = (message, exitCode) => Object.assign(Error(message), { exitCode });
const digestPattern = /^[a-f0-9]{64}$/;
const keyPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const filesIn = (directory, pattern) => {
  const files = readdirSync(directory, { withFileTypes: true })
    .filter((file) => file.isFile() && pattern.test(file.name))
    .map((file) => file.name)
    .sort();
  if (!files.length || files.length > 100)
    throw Error('Choose a directory containing 1–100 supported files');
  return files;
};
const partialKey = (key, file) =>
  createHash('sha256')
    .update(JSON.stringify([key, file]))
    .digest('hex');
const jsonObject = (text) => {
  const result = structured(text);
  if (!result || typeof result !== 'object' || Array.isArray(result))
    throw Error('Expected a mapping object');
  return result;
};
const jobPath = (id, drift = false) => (drift ? '/drift-jobs/' : '/jobs/') + encodeURIComponent(id);
const isPlanBundle = (value) => value.kind === 'AutomationProfilePlanBundle' && value.version === 1;

export async function automationCli(
  args,
  {
    env = process.env,
    request = fetch,
    output = console.log,
    warn = console.error,
    now = () => performance.now(),
    sleep = delay,
  } = {},
) {
  const [command, ...rest] = args,
    options = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--wait') {
      options.wait = true;
      continue;
    }
    if (!/^--[a-z-]+$/.test(rest[i] || '') || rest[i + 1] === undefined)
      throw Error('Options use --name value');
    options[rest[i].slice(2)] = rest[++i];
  }
  const read = (name) => {
    if (!options[name]) throw Error('Missing --' + name);
    return readFileSync(options[name], 'utf8');
  };
  let result;
  if (options.inline !== undefined && command !== 'export')
    throw Error('--inline applies to profile export');
  const inline = parsePortableInline(options.inline);
  if (options.wait && !['apply', 'drift-apply', 'status', 'drift-status'].includes(command))
    throw Error('--wait applies to apply and status commands');
  if (!options.wait && options.timeout) throw Error('--timeout requires --wait');
  const timeout = Number(options.timeout || 600);
  if (options.wait && (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600))
    throw Error('--timeout must be an integer from 1 to 3600 seconds');
  const deadline = options.wait ? now() + timeout * 1000 : Infinity;
  if (command === 'validate') {
    const document = portable(read('file'));
    const { document: preview, ...details } = isProfile(document)
      ? portableValidationResult(document)
      : { document, requiredBindings: document.references.map((r) => r.reference) };
    result = {
      valid: true,
      ...details,
      externalWrites: 0,
    };
  } else if (command === 'diff') {
    const before = portable(read('before')),
      after = portable(read('after')),
      inlineWarnings = [];
    if (isProfile(before) !== isProfile(after))
      throw Error('Compare the same portable document kind');
    result = {
      changes: isProfile(before)
        ? portableDiff(before, after, inlineWarnings)
        : ['fields', 'resources', 'references']
            .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
            .map((field) => ({ field, before: before[field], after: after[field] })),
      externalWrites: 0,
      ...(inlineWarnings.length ? { inlineWarnings } : {}),
    };
  } else {
    if (!env.FACTORY_AUTOMATION_TOKEN)
      throw Error('Set FACTORY_AUTOMATION_TOKEN in the CI secret environment');
    const base = new URL(options.url || env.FACTORY_URL || '');
    if (
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      !['https:', 'http:'].includes(base.protocol) ||
      (base.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))
    )
      throw Error('Use HTTPS, or loopback HTTP for an isolated fixture');
    if (!options.customer) throw Error('Missing --customer');
    const prefix =
      base.origin + '/api/automation/v1/customers/' + encodeURIComponent(options.customer);
    const send = async (path, method = 'GET', body = undefined, key = undefined) => {
      const remaining = Math.min(60000, Math.ceil(deadline - now()));
      if (remaining <= 0) throw exitError('Timed out waiting for automation jobs', 2);
      let response;
      try {
        response = await request(prefix + path, {
          method,
          redirect: 'error',
          headers: {
            Authorization: 'Bearer ' + env.FACTORY_AUTOMATION_TOKEN,
            'Content-Type': 'application/json',
            ...(key ? { 'Idempotency-Key': key } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(remaining),
        });
      } catch {
        if (now() >= deadline) throw exitError('Timed out waiting for automation jobs', 2);
        throw Error('Automation API request did not complete');
      }
      if (!response.ok) throw Error('Automation API request failed with HTTP ' + response.status);
      return response.json();
    };
    const applyProfile = (plan, reviewDigest, key) =>
      send(
        '/profile-plans/' + encodeURIComponent(plan.id) + '/execute',
        'POST',
        {
          reviewDigest,
          expectedDirectoryId: plan.expectedDirectoryId,
          expectedRevision: plan.expectedRevision,
        },
        key,
      );
    const waitFor = async (paths, jobs) => {
      const active = new Set(paths.keys());
      while (active.size) {
        for (const index of active) {
          const status = jobs[index].status;
          if (status === 'completed') active.delete(index);
          else if (['failed', 'cancelled', 'interrupted', 'blocked'].includes(status))
            throw exitError('Automation job ' + jobs[index].id + ' ended with status ' + status, 3);
          else if (!['planned', 'queued', 'running', 'pending'].includes(status))
            throw Error('Unexpected automation job status');
        }
        if (!active.size) return jobs;
        const remaining = deadline - now();
        if (remaining <= 0) throw exitError('Timed out waiting for automation jobs', 2);
        await sleep(Math.min(2000, remaining));
        for (const index of active) jobs[index] = await send(paths[index]);
      }
      return jobs;
    };
    if (options.dir && !['plan', 'apply'].includes(command))
      throw Error('--dir applies only to plan and apply');
    const applyFile = command === 'apply' && options.plan ? jsonObject(read('plan')) : undefined;
    const batch = options.dir || (applyFile && isPlanBundle(applyFile));
    if (batch) {
      if (!keyPattern.test(options.key || ''))
        throw Error('Supply a stable --key for idempotent retries');
      if (command === 'plan') {
        if (options.file) throw Error('Choose --dir or --file');
        const mappings = jsonObject(read('mapping'));
        const inputs = filesIn(options.dir, /\.(?:json|ya?ml)$/i).map((file) => {
          const mapping = Object.hasOwn(mappings, file) ? mappings[file] : null;
          if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping))
            throw Error('Missing an explicit mapping for ' + file);
          return {
            file,
            body: {
              ...mapping,
              document: parsePortable(readFileSync(join(options.dir, file), 'utf8')),
            },
          };
        });
        const items = [];
        for (const { file, body } of inputs)
          items.push({
            file,
            plan: await send('/profile-plans', 'POST', body, partialKey(options.key, file)),
          });
        result = {
          kind: 'AutomationProfilePlanBundle',
          version: 1,
          customer: options.customer,
          items,
        };
      } else {
        if (options.dir && options.plan) throw Error('Choose --dir or --plan');
        if (options['review-digest']) throw Error('Supply --review-digests for a batch of plans');
        if (applyFile && applyFile.customer !== options.customer)
          throw Error('The plan bundle belongs to a different customer');
        const items =
          applyFile?.items ||
          filesIn(options.dir, /\.json$/i).map((file) => ({
            file,
            plan: jsonObject(readFileSync(join(options.dir, file), 'utf8')),
          }));
        const digests = jsonObject(read('review-digests'));
        if (
          !Array.isArray(items) ||
          !items.length ||
          items.length > 100 ||
          new Set(items.map((i) => i.file)).size !== items.length
        )
          throw Error('Invalid plan bundle');
        for (const { file, plan } of items)
          if (
            typeof file !== 'string' ||
            basename(file) !== file ||
            typeof plan?.id !== 'string' ||
            !Object.hasOwn(digests, file) ||
            !digestPattern.test(digests[file]) ||
            digests[file] !== plan.reviewDigest
          )
            throw Error('Supply the exact reviewed digest for every plan');
        const jobs = [];
        for (const { file, plan } of items)
          jobs.push(await applyProfile(plan, digests[file], partialKey(options.key, file)));
        if (options.wait)
          await waitFor(
            jobs.map((job) => jobPath(job.id)),
            jobs,
          );
        result = { items: items.map(({ file }, index) => ({ file, job: jobs[index] })) };
      }
    } else {
      let path,
        method = 'GET',
        body;
      if (command === 'export') {
        if (!options.profile) throw Error('Missing --profile');
        path = '/profiles/' + encodeURIComponent(options.profile) + '/export';
        if (inline.length) path += '?' + new URLSearchParams({ inline: inline.join(',') });
      } else if (command === 'desired-export' || command === 'inspect') {
        if (!options.app) throw Error('Missing --app');
        path =
          '/deployments/' +
          encodeURIComponent(options.app) +
          (command === 'inspect' ? '/drift/inspect' : '/desired/export');
        if (command === 'inspect') {
          method = 'POST';
          body = {};
        }
      } else if (command === 'plan') {
        const mapping = JSON.parse(read('mapping'));
        path = '/profile-plans';
        method = 'POST';
        body = { ...mapping, document: parsePortable(read('file')) };
      } else if (command === 'drift-plan' || command === 'desired-plan') {
        if (!options.app) throw Error('Missing --app');
        path =
          '/deployments/' +
          encodeURIComponent(options.app) +
          (command === 'drift-plan' ? '/drift-plans' : '/desired-import-plans');
        method = 'POST';
        body = structured(read('mapping'));
        if (command === 'desired-plan')
          body.document = parsePortableDesired(structured(read('file')));
      } else if (command === 'apply') {
        const plan = applyFile || jsonObject(read('plan'));
        if (!options['review-digest'] || options['review-digest'] !== plan.reviewDigest)
          throw Error('Supply the exact --review-digest from the reviewed plan');
        path = '/profile-plans/' + encodeURIComponent(plan.id) + '/execute';
        method = 'POST';
        body = {
          reviewDigest: plan.reviewDigest,
          expectedDirectoryId: plan.expectedDirectoryId,
          expectedRevision: plan.expectedRevision,
        };
      } else if (command === 'drift-apply') {
        const plan = JSON.parse(read('plan'));
        if (!options['review-digest'] || options['review-digest'] !== plan.automation?.reviewDigest)
          throw Error('Supply the exact --review-digest from the reviewed drift plan');
        path = '/drift-plans/' + encodeURIComponent(plan.id) + '/execute';
        method = 'POST';
        body = {
          reviewDigest: plan.automation.reviewDigest,
          revision: plan.revision,
          expectedDirectoryId: plan.automation.expectedDirectoryId,
        };
      } else if (command === 'status' || command === 'drift-status') {
        if (!options.job) throw Error('Missing --job');
        path = jobPath(options.job, command === 'drift-status');
      } else
        throw Error(
          'Commands: validate, diff, export, plan, apply, status, inspect, desired-export, desired-plan, drift-plan, drift-apply, drift-status',
        );
      if (method === 'POST' && command !== 'inspect' && !keyPattern.test(options.key || ''))
        throw Error('Supply a stable --key for idempotent retries');
      result = await send(path, method, body, options.key);
      if (options.wait)
        [result] = await waitFor([jobPath(result.id, command.startsWith('drift-'))], [result]);
      if (command === 'export') {
        for (const field of inline)
          if (
            Array.isArray(result.inlineWarnings) &&
            result.inlineWarnings.some(
              (item) => item?.field === field && item.reason === 'credential-like-content',
            )
          )
            warn(`${field} was exported as a binding because it contains credential-like content.`);
        result = result.document;
      }
    }
  }
  const text = JSON.stringify(result, null, 2) + '\n';
  if (options.out) writeFileSync(options.out, text, { encoding: 'utf8', mode: 0o600 });
  else output(text);
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  automationCli(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = error.exitCode || 1;
  });
