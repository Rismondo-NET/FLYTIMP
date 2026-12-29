import { runningAppSettingSchema } from './running-app-defaults.js';
import { runningAppSettingsWriteSchema } from './running-app-settings.js';
import { portableProfileSchema } from './portable-profiles.js';
import { portableDesiredSchema } from './desired-configuration.js';
import {
  automationCampaignPreviewRequest,
  automationOperationRequests,
} from './automation-operations.js';
import { certificateDeploymentRequest } from './console-certificate.js';
function jsonSchema(schema) {
  const d = schema._def,
    type = d.typeName;
  if (type === 'ZodEffects') return jsonSchema(d.schema);
  if (type === 'ZodDefault') return { ...jsonSchema(d.innerType), default: d.defaultValue() };
  if (type === 'ZodOptional') return jsonSchema(d.innerType);
  if (type === 'ZodNullable') return { anyOf: [jsonSchema(d.innerType), { type: 'null' }] };
  if (type === 'ZodObject') {
    const shape = d.shape();
    return {
      type: 'object',
      properties: Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, jsonSchema(v)])),
      required: Object.entries(shape)
        .filter(([, v]) => !v.isOptional())
        .map(([k]) => k),
      additionalProperties: d.unknownKeys !== 'strict',
    };
  }
  if (type === 'ZodArray')
    return {
      type: 'array',
      items: jsonSchema(d.type),
      ...(d.minLength ? { minItems: d.minLength.value } : {}),
      ...(d.maxLength ? { maxItems: d.maxLength.value } : {}),
    };
  if (type === 'ZodRecord')
    return {
      type: 'object',
      additionalProperties: jsonSchema(d.valueType),
      ...(d.keyType._def.typeName === 'ZodEnum'
        ? { propertyNames: { enum: d.keyType._def.values } }
        : {}),
    };
  if (type === 'ZodEnum') return { type: 'string', enum: d.values };
  if (type === 'ZodLiteral') return { const: d.value };
  if (type === 'ZodUnion' || type === 'ZodDiscriminatedUnion')
    return { anyOf: d.options.map(jsonSchema) };
  if (type === 'ZodBoolean') return { type: 'boolean' };
  if (type === 'ZodString') {
    const result = { type: 'string' };
    for (const c of d.checks || [])
      if (c.kind === 'min') result.minLength = c.value;
      else if (c.kind === 'max') result.maxLength = c.value;
      else if (c.kind === 'regex') result.pattern = c.regex.source;
      else if (c.kind === 'url') result.format = 'uri';
    return result;
  }
  if (type === 'ZodNumber') {
    const result = { type: 'number' };
    for (const c of d.checks || [])
      if (c.kind === 'int') result.type = 'integer';
      else if (c.kind === 'min') result.minimum = c.value;
      else if (c.kind === 'max') result.maximum = c.value;
    return result;
  }
  return {};
}
export const portableJsonSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://packagefactory.invalid/schemas/deployment-profile-v1.json',
  title: 'Portable deployment profile v1',
  ...jsonSchema(portableProfileSchema),
};
export const portableDesiredJsonSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://packagefactory.invalid/schemas/desired-configuration-v1.json',
  title: 'Portable desired configuration v1',
  ...jsonSchema(portableDesiredSchema),
};
const ref = (name) => ({ $ref: '#/components/schemas/' + name }),
  string = { type: 'string' },
  obj = (properties, required = Object.keys(properties)) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  });
const inlineWarning = obj({ field: string, reason: { const: 'credential-like-content' } });
const inlineWarnings = { type: 'array', items: inlineWarning };
const schemas = {
  RunningAppSetting: jsonSchema(runningAppSettingSchema),
  RunningAppSettingsWrite: {
    ...jsonSchema(runningAppSettingsWriteSchema),
    description:
      'Interactive console administrator setting only. Not portable and not writable through automation credentials. prompt-close additionally requires confirmClose=true on every write.',
  },
  PortableProfile: portableJsonSchema,
  Error: obj({ error: string }),
  ImportPlanRequest: obj(
    {
      document: { oneOf: [ref('PortableProfile'), string] },
      bindings: { type: 'object', additionalProperties: true },
      profileId: string,
      expectedRevision: { type: 'string', pattern: '^(absent|[a-f0-9]{64})$' },
      expectedDirectoryId: { type: ['string', 'null'] },
    },
    ['document', 'expectedRevision', 'expectedDirectoryId'],
  ),
  ExecutePlanRequest: obj({
    reviewDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    expectedRevision: string,
    expectedDirectoryId: { type: ['string', 'null'] },
  }),
  Plan: {
    type: 'object',
    required: [
      'id',
      'reviewDigest',
      'expectedRevision',
      'expectedDirectoryId',
      'expiresAt',
      'changes',
    ],
    properties: {
      id: string,
      kind: { const: 'profile-import' },
      profileId: string,
      reviewDigest: string,
      expectedRevision: string,
      expectedDirectoryId: { type: ['string', 'null'] },
      expiresAt: { type: 'string', format: 'date-time' },
      status: string,
      document: ref('PortableProfile'),
      inlineWarnings,
      changes: { type: 'array', items: { type: 'object' } },
      bindingFingerprints: { type: 'object', additionalProperties: string },
    },
  },
  Job: obj(
    {
      id: string,
      tenantId: string,
      planId: string,
      status: { enum: ['queued', 'completed', 'failed', 'cancelled'] },
      createdAt: string,
      finishedAt: string,
      result: { type: 'object' },
      error: { type: 'object' },
    },
    ['id', 'tenantId', 'planId', 'status', 'createdAt'],
  ),
};
const parameter = (name, location, required = true) => ({
  name,
  in: location,
  required,
  schema: string,
});
/**
 * @param {string} summary
 * @param {string} action
 * @param {object} response
 * @param {{body?: object, status?: string, params?: object[]}} [options]
 */
function operation(summary, action, response, { body, status = '200', params = [] } = {}) {
  return {
    summary,
    'x-required-action': action,
    parameters: params,
    ...(body
      ? { requestBody: { required: true, content: { 'application/json': { schema: body } } } }
      : {}),
    responses: {
      [status]: { description: 'Success', content: { 'application/json': { schema: response } } },
      ...Object.fromEntries(
        ['400', '401', '403', '404', '409', '422', '429'].map((code) => [
          code,
          {
            description: {
              400: 'Invalid request',
              401: 'Credential expired or revoked',
              403: 'Action not allowed',
              404: 'Scoped resource not found',
              409: 'Stale, expired or conflicting reviewed plan',
              422: 'Required packaging configuration is incomplete',
              429: 'Rate limit exceeded',
            }[code],
            content: { 'application/json': { schema: ref('Error') } },
          },
        ]),
      ),
    },
  };
}
const customer = parameter('tenantId', 'path'),
  id = parameter('id', 'path'),
  key = parameter('Idempotency-Key', 'header');
export const automationOpenApi = {
  openapi: '3.1.1',
  info: {
    title: 'FLYTIMP Automation API',
    version: '1.0.0',
    description:
      'Bearer-only API. Interactive sessions approve operation plans through the console API. Profile import changes local configuration. Separate reviewed operation scopes cover builds, publication, rings and campaigns. Platform scopes apply to the whole installation and update the platform without a console approval. Explicit reference mappings stay outside portable documents. Loopback fixtures can use HTTP. The server enforces recipe and lifecycle semantics in addition to JSON Schema.',
  },
  'x-console-running-applications': {
    settingsPath: '/api/tenants/{tenantId}/running-app/settings',
    previewPath: '/api/tenants/{tenantId}/running-app/preview',
    noticeDismissPath: '/api/tenants/{tenantId}/running-app/notice/dismiss',
    authentication: 'Console session and CSRF; settings and notice writes require administrator',
    writeSchema: '#/components/schemas/RunningAppSettingsWrite',
    portable: false,
    automationWritable: false,
  },
  servers: [{ url: '/api/automation/v1' }],
  security: [{ automationBearer: [] }],
  components: {
    securitySchemes: {
      automationBearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'pfa_<identity UUID>.<256-bit random secret>',
      },
    },
    schemas,
  },
  paths: {
    '/openapi.json': {
      get: operation('Read this API contract', 'authenticated', { type: 'object' }),
    },
    '/customers': {
      get: operation('List scoped customers and current directory bindings', 'authenticated', {
        type: 'object',
      }),
    },
    '/customers/{tenantId}/profiles': {
      get: operation(
        'List profiles with revision hashes and cursor pagination',
        'profiles:read',
        { type: 'object' },
        {
          params: [
            customer,
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            },
            parameter('after', 'query', false),
          ],
        },
      ),
    },
    '/customers/{tenantId}/profiles/{id}/export': {
      get: operation(
        'Export a portable profile with opaque bindings by default and select safe fields to inline',
        'profiles:read',
        { type: 'object' },
        {
          params: [
            customer,
            id,
            { name: 'format', in: 'query', schema: { enum: ['json', 'yaml'], default: 'json' } },
            {
              ...parameter('inline', 'query', false),
              description:
                'Comma-separated portable field names. Credential-like content remains a binding and is reported in inlineWarnings or the YAML warning header.',
            },
          ],
        },
      ),
    },
    '/customers/{tenantId}/profiles/validate': {
      post: operation(
        'Validate portable structure without external writes or persisted plans',
        'profiles:read',
        obj(
          {
            valid: { const: true },
            document: ref('PortableProfile'),
            requiredBindings: {
              type: 'array',
              items: string,
              description: 'Binding aliases required to plan the submitted document.',
            },
            redactedFields: {
              type: 'array',
              items: string,
              description: 'Fields replaced by bindings in the review document.',
            },
            externalWrites: { const: 0 },
            inlineWarnings,
          },
          ['valid', 'document', 'requiredBindings', 'externalWrites'],
        ),
        {
          params: [customer],
          body: obj({ document: { oneOf: [ref('PortableProfile'), string] } }),
        },
      ),
    },
    '/customers/{tenantId}/profile-plans': {
      post: operation(
        'Validate resolved bindings and persist an exact review plan',
        'profiles:plan',
        ref('Plan'),
        { params: [customer, key], body: ref('ImportPlanRequest'), status: '201' },
      ),
    },
    '/customers/{tenantId}/profile-plans/{id}': {
      get: operation('Read a plan belonging to this credential', 'profiles:read', ref('Plan'), {
        params: [customer, id],
      }),
    },
    '/customers/{tenantId}/profile-plans/{id}/execute': {
      post: operation(
        'Queue the exact reviewed plan, with durable idempotency',
        'profiles:apply',
        ref('Job'),
        { params: [customer, id, key], body: ref('ExecutePlanRequest'), status: '202' },
      ),
    },
    '/customers/{tenantId}/jobs/{id}': {
      get: operation(
        'Read durable execution status belonging to this credential',
        'jobs:read',
        ref('Job'),
        { params: [customer, id] },
      ),
    },
  },
};
Object.assign(automationOpenApi.components.schemas, {
  PortableDesired: portableDesiredJsonSchema,
  DriftPlanRequest: obj({
    snapshotId: { type: 'string', format: 'uuid' },
    expectedDesiredRevision: string,
    reason: { type: 'string', minLength: 3, maxLength: 1000 },
    choices: {
      type: 'array',
      minItems: 1,
      maxItems: 200,
      items: obj({
        key: string,
        action: { enum: ['adopt-live', 'restore-desired', 'leave-unmanaged'] },
      }),
    },
  }),
  DesiredImportRequest: obj(
    {
      document: ref('PortableDesired'),
      mappings: { type: 'object', additionalProperties: true },
      snapshotId: { type: 'string', format: 'uuid' },
      expectedDesiredRevision: string,
      reason: { type: 'string', minLength: 3, maxLength: 1000 },
    },
    ['document', 'snapshotId', 'expectedDesiredRevision', 'reason'],
  ),
  DriftExecuteRequest: obj({
    revision: string,
    reviewDigest: string,
    expectedDirectoryId: { type: ['string', 'null'] },
  }),
});
const appId = parameter('appId', 'path');
Object.assign(automationOpenApi.paths, {
  '/customers/{tenantId}/deployments/{appId}/drift': {
    get: operation(
      'Read stored desired configuration and drift evidence',
      'drift:read',
      { type: 'object' },
      { params: [customer, appId] },
    ),
  },
  '/customers/{tenantId}/deployments/{appId}/drift/inspect': {
    post: operation(
      'Collect read-only Intune configuration into a local snapshot',
      'drift:read',
      { type: 'object' },
      { params: [customer, appId] },
    ),
  },
  '/customers/{tenantId}/deployments/{appId}/desired/export': {
    get: operation(
      'Export owned desired values with symbolic customer-resource references',
      'drift:read',
      ref('PortableDesired'),
      { params: [customer, appId] },
    ),
  },
  '/customers/{tenantId}/deployments/{appId}/drift-plans': {
    post: operation(
      'Review exact adopt, restore or unmanage choices against observed state',
      'drift:plan',
      { type: 'object' },
      { params: [customer, appId, key], body: ref('DriftPlanRequest'), status: '201' },
    ),
  },
  '/customers/{tenantId}/deployments/{appId}/desired-import-plans': {
    post: operation(
      'Review portable desired intent and explicit resource mappings; apply changes local intent only',
      'drift:plan',
      { type: 'object' },
      { params: [customer, appId, key], body: ref('DesiredImportRequest'), status: '201' },
    ),
  },
  '/customers/{tenantId}/drift-plans/{id}': {
    get: operation(
      'Read this credential’s reviewed drift plan',
      'drift:read',
      { type: 'object' },
      { params: [customer, id] },
    ),
  },
  '/customers/{tenantId}/drift-plans/{id}/execute': {
    post: operation(
      'Queue exact reviewed desired-plan execution; restore choices can write Intune',
      'drift:apply',
      { type: 'object' },
      { params: [customer, id, key], body: ref('DriftExecuteRequest'), status: '202' },
    ),
  },
  '/customers/{tenantId}/drift-jobs/{id}': {
    get: operation(
      'Read durable desired-plan steps and job status',
      'jobs:read',
      { type: 'object' },
      { params: [customer, id] },
    ),
  },
});
automationOpenApi.paths['/customers/{tenantId}/profiles/{id}/export'].get.responses['200'].content[
  'application/yaml'
] = {
  schema: {
    type: 'string',
    description: 'PortableProfile serialized as YAML; optimistic revision is in ETag',
  },
};
const profileExport =
  automationOpenApi.paths['/customers/{tenantId}/profiles/{id}/export'].get.responses['200'];
profileExport.content['application/json'].schema = obj(
  {
    profileId: string,
    revision: string,
    document: ref('PortableProfile'),
    inlineWarnings,
  },
  ['profileId', 'revision', 'document'],
);
Object.assign(profileExport, {
  headers: {
    'X-FLYTIMP-Inline-Warnings': {
      description:
        'YAML responses with refused fields carry a JSON array of field names and reason codes.',
      content: { 'application/json': { schema: inlineWarnings } },
    },
  },
});
for (const name of ['reporting', 'risk', 'update-health', 'inventory'])
  automationOpenApi.paths['/customers/{tenantId}/' + name] = {
    get: operation(
      'Read cached customer ' + name,
      name + ':read',
      { type: 'object' },
      { params: [customer] },
    ),
  };

const digest = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const operationPlan = {
  type: 'object',
  required: [
    'id',
    'tenantId',
    'operation',
    'resourceId',
    'resourceRevision',
    'request',
    'reviewDigest',
    'expiresAt',
    'status',
  ],
  properties: {
    id: string,
    tenantId: string,
    operation: { enum: Object.keys(automationOperationRequests) },
    resourceId: string,
    resourceRevision: digest,
    request: { type: 'object' },
    preview: { type: 'object' },
    reviewDigest: digest,
    expiresAt: { type: 'string', format: 'date-time' },
    approvedBy: string,
    status: { enum: ['planned', 'approved', 'executing', 'applied', 'failed'] },
    result: { type: 'object' },
  },
};
for (const [kind, request] of Object.entries(automationOperationRequests)) {
  const base = '/customers/{tenantId}/operations/' + kind + '/plans';
  automationOpenApi.paths[base] = {
    post: operation(
      'Prepare an exact operation plan for console review',
      kind + ':write',
      operationPlan,
      {
        params: [customer, key],
        status: '201',
        body: obj({
          resourceId: string,
          expectedDirectoryId: { type: ['string', 'null'] },
          request: jsonSchema(request),
        }),
      },
    ),
  };
  automationOpenApi.paths[base + '/{id}'] = {
    get: operation(
      'Read this credential’s reviewed operation plan and status',
      kind + ':write',
      operationPlan,
      { params: [customer, id] },
    ),
  };
  automationOpenApi.paths[base + '/{id}/execute'] = {
    post: operation(
      'Dispatch the exact operation after interactive approval',
      kind + ':write',
      operationPlan,
      {
        params: [customer, id, key],
        status: '202',
        body: obj({ reviewDigest: digest }),
      },
    ),
  };
}
automationOpenApi.paths['/customers/{tenantId}/operations/campaigns/preview'] = {
  post: operation(
    'Preview the campaign for the route’s customer',
    'campaigns:write',
    { type: 'object' },
    {
      params: [customer],
      status: '201',
      body: jsonSchema(automationCampaignPreviewRequest),
    },
  ),
};

const nullableString = { type: ['string', 'null'] };
const open = (properties, required = []) => ({ type: 'object', properties, required });
Object.assign(automationOpenApi.components.schemas, {
  PlatformStatus: open(
    {
      version: { type: 'string', description: 'Installed platform version' },
      supported: {
        type: 'boolean',
        description: 'Whether this installation can prepare and install releases',
      },
      checking: { type: 'boolean' },
      check: {
        anyOf: [
          open({
            status: { enum: ['available', 'no_release', 'unavailable'] },
            checkedAt: string,
            message: string,
            candidate: {
              anyOf: [
                open({
                  key: {
                    type: 'string',
                    description: 'Identity of the reviewed asset; send it to prepare',
                  },
                  version: string,
                  publishedAt: nullableString,
                  sha256: string,
                  bytes: { type: 'integer' },
                  notes: string,
                  url: string,
                }),
                { type: 'null' },
              ],
            },
          }),
          { type: 'null' },
        ],
      },
      operation: {
        anyOf: [
          open({
            operationId: string,
            phase: { enum: ['preparing', 'prepared', 'installing', 'completed', 'failed'] },
            step: string,
            version: string,
            message: string,
            updatedAt: string,
            taskState: { enum: ['running', 'stopped', 'unknown'] },
            recovering: { type: 'boolean' },
            recoveryAvailable: { type: 'boolean' },
            outcomeVersion: string,
            failure: {
              anyOf: [
                open({ phase: string, message: string, rollback: string, logExcerpt: string }),
                { type: 'null' },
              ],
            },
          }),
          { type: 'null' },
        ],
      },
      blockers: {
        type: 'array',
        items: string,
        description: 'Active work that refuses installation and recovery',
      },
      jobs: {
        type: 'array',
        items: { type: 'object' },
        description: 'Update history and active platform work',
      },
    },
    ['version', 'supported', 'checking', 'operation', 'blockers', 'jobs'],
  ),
  PackageJob: open(
    {
      id: string,
      tenantId: string,
      kind: string,
      status: string,
      origin: string,
      recipeId: string,
      application: string,
      buildId: string,
      createdAt: string,
      startedAt: string,
      finishedAt: string,
      updatedAt: string,
      message: string,
      error: string,
      code: string,
      waitReason: string,
    },
    ['id', 'tenantId', 'kind', 'status'],
  ),
});
const platformStatus = ref('PlatformStatus');
automationOpenApi.paths['/platform-updates'] = {
  get: operation(
    'Read the installed version, available release, current update operation, history and blockers',
    'platform:read',
    platformStatus,
  ),
};
for (const [
  name,
  summary,
  options,
] of /** @type {Array<[string, string, {status?: string, body?: object}]>} */ ([
  ['check', 'Check for a newer platform release', {}],
  [
    'prepare',
    'Download and verify the checked release',
    { status: '202', body: obj({ key: string }) },
  ],
  [
    'install',
    'Install the prepared release; the service restarts',
    { status: '202', body: obj({ operationId: string, version: string }) },
  ],
  [
    'recover',
    'Recover a failed or interrupted installation; this can roll back the database',
    {
      status: '202',
      body: obj({ operationId: string, version: string, confirm: { const: true } }),
    },
  ],
])) {
  const post = operation(summary, 'platform-updates:write', platformStatus, options);
  post.responses['409'].description = 'Platform work is active or the operation state changed';
  automationOpenApi.paths['/platform-updates/' + name] = { post };
}
const certificateFingerprint = { type: 'string', pattern: '^[a-f0-9]{64}$' };
Object.assign(automationOpenApi.components.schemas, {
  CertificateDeployment: open(
    {
      deploymentId: string,
      state: {
        enum: ['installing', 'installed', 'restored', 'failed'],
        description:
          'installed and restored are confirmed by a new TLS connection; failed needs a person',
      },
      code: { type: 'string', description: 'Reason for restored or failed, otherwise empty' },
      fingerprint: certificateFingerprint,
      previousFingerprint: certificateFingerprint,
      updatedAt: string,
    },
    ['deploymentId', 'state', 'code', 'fingerprint', 'previousFingerprint', 'updatedAt'],
  ),
  ConsoleCertificate: open(
    {
      instanceId: { type: 'string', description: 'Random identity of this installation' },
      platformVersion: string,
      hostname: {
        type: 'string',
        description: 'Host of the Console HTTPS address, or empty if none is saved',
      },
      port: { type: 'integer' },
      certificate: open({
        fingerprint: certificateFingerprint,
        notBefore: string,
        notAfter: string,
        dnsNames: { type: 'array', items: string },
        chain: { type: 'string', description: 'PEM of the leaf and its intermediates' },
      }),
      deployment: { anyOf: [ref('CertificateDeployment'), { type: 'null' }] },
      credential: open({
        expiresAt: nullableString,
        actions: { type: 'array', items: string },
      }),
    },
    [
      'instanceId',
      'platformVersion',
      'hostname',
      'port',
      'certificate',
      'deployment',
      'credential',
    ],
  ),
});
automationOpenApi.paths['/platform-certificate'] = {
  get: operation(
    'Read the certificate that the console serves now, and its latest deployment',
    'platform-certificate:read',
    ref('ConsoleCertificate'),
  ),
};
const certificateDeployment = operation(
  'Replace the certificate of the console without a restart',
  'platform-certificate:write',
  ref('CertificateDeployment'),
  { body: jsonSchema(certificateDeploymentRequest) },
);
certificateDeployment.responses['202'] = {
  ...certificateDeployment.responses['200'],
  description: 'Not finished. Read the deployment before anything else.',
};
certificateDeployment.responses['409'].description =
  'CERTIFICATE_CHANGED, DEPLOYMENT_CONFLICT, DEPLOYMENT_RUNNING, PLATFORM_BUSY, HOSTNAME_NOT_SET or HTTPS_NOT_MANAGED';
certificateDeployment.responses['422'].description =
  'CERTIFICATE_INVALID, FINGERPRINT_MISMATCH or HOSTNAME_MISMATCH';
automationOpenApi.paths['/platform-certificate/deployments'] = { post: certificateDeployment };
automationOpenApi.paths['/platform-certificate/deployments/{deploymentId}'] = {
  get: operation(
    'Read one certificate deployment; the latest 20 are kept',
    'platform-certificate:read',
    ref('CertificateDeployment'),
    { params: [parameter('deploymentId', 'path')] },
  ),
};
const optionalQuery = (name) => parameter(name, 'query', false);
automationOpenApi.paths['/customers/{tenantId}/package-jobs'] = {
  get: operation(
    'List the customer’s package and deployment jobs, newest first',
    'package-jobs:read',
    obj({
      items: { type: 'array', items: ref('PackageJob') },
      nextCursor: nullableString,
    }),
    {
      params: [
        customer,
        optionalQuery('status'),
        optionalQuery('kind'),
        {
          name: 'limit',
          in: 'query',
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        },
        optionalQuery('after'),
      ],
    },
  ),
};
automationOpenApi.paths['/customers/{tenantId}/package-jobs/{id}'] = {
  get: operation('Read one package or deployment job', 'package-jobs:read', ref('PackageJob'), {
    params: [customer, id],
  }),
};
