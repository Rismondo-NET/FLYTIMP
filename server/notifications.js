import { redactStoredText } from './bridge.js';
import { createHash, createHmac, randomUUID, randomBytes } from 'node:crypto';
import { systemNow } from './clock.js';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { z } from 'zod';
import { encrypt, decrypt } from './security.js';
import { updateHealthEvidenceStale } from './update-health.js';
import { storedReportAbsences } from './report-retention.js';
import { automaticUpdatesPaused } from './lifecycle-conflicts.js';
import { credentialLabels, signingExpirySourceId } from './credential-expiry.js';
import { inactiveReportingApps } from './assignment-evidence.js';
import { deliveryEvidence, riskDelivery, unresolvedSourceRecipes } from './risk-delivery.js';
import { compareVersions } from './domain.js';
import { approvalDue, currentResults, stageToCheck } from './stage-check.js';
import { skipConditionGapMs, skipConditionId, skippedAppClass } from './skipped-app-condition.js';
import { updateStalls } from './update-stalls.js';
import {
  digestLabels,
  emailEvents,
  notificationConsoleUrl,
  notificationEmailContext,
  renderNotificationEmail,
  sendNotificationEmail,
} from './notification-email.js';
import { customerTagsSchema, matchesCustomerTags } from './customer-tags.js';
import { clipText } from './text-presentation.js';
import { withoutAddressCredentials } from './address-credentials.js';
import {
  privateWebhookAllowlistSchema,
  privateWebhookPolicy,
  webhookHeadersSchema,
} from './notification-webhook-policy.js';
import { MailServerError, mailServerSettings, safeMailServer, sendMail } from './smtp.js';

export const reportConsoleUrlRequired = 'REPORT_CONSOLE_URL_REQUIRED';

const hasCurrentFailure = (issue, directoryId, now) =>
  !!directoryId &&
  issue?.directoryId === directoryId &&
  issue.status === 'open' &&
  issue.deviceCount > 0 &&
  !updateHealthEvidenceStale(issue, now);

const defaultNotificationEvents = /** @type {const} */ ([
  'publication.succeeded',
  'publication.failed',
  'rollout.paused',
  'approval.needed',
  'version.transition',
  'connection.failed',
  'certificate.expiring',
  'credential.expiring',
  'update-health.issue',
  'update-health.fix-pending',
  'update-health.fix-applied',
  'remediation.blocked',
  'content-refresh.pending',
  'content-refresh.applied',
  'content-refresh.failed',
  'risk.finding',
]);
export const notificationEvents = /** @type {const} */ ([
  ...defaultNotificationEvents,
  'connection.recovered',
  'rollout.recovered',
  'approval.resolved',
  'update-health.resolved',
  'remediation.recovered',
  'drift.detected',
  'drift.resolved',
  'campaign.target.blocked',
  'campaign.target.recovered',
  'campaign.target.completed',
]);
const labels = {
  'publication.succeeded': 'Publication succeeded',
  'publication.failed': 'Publication failed',
  'rollout.paused': 'Rollout paused',
  'approval.needed': 'Approval needed',
  'version.transition': 'Version transition updated',
  'connection.failed': 'Customer connection failed',
  'certificate.expiring': 'Signing certificate expires soon',
  'credential.expiring': 'Credential renewal needed',
  'update-health.issue': 'Update failures detected',
  'update-health.fix-pending': 'Fix needs approval',
  'update-health.fix-applied': 'Fix applied',
  'remediation.blocked': 'Update health scripts are blocked',
  'content-refresh.pending': 'Published content needs review',
  'content-refresh.applied': 'Published content refreshed',
  'content-refresh.failed': 'Published content refresh needs attention',
  'risk.finding': 'Product risk finding',
  'connection.recovered': 'Customer connection recovered',
  'rollout.recovered': 'Rollout resumed',
  'approval.resolved': 'Rollout approval resolved',
  'update-health.resolved': 'Update health incident resolved',
  'remediation.recovered': 'Update health scripts are available again',
  'drift.detected': 'Deployment drift detected',
  'drift.resolved': 'Deployment drift resolved',
  'campaign.target.blocked': 'Campaign target needs attention',
  'campaign.target.recovered': 'Campaign target resumed',
  'campaign.target.completed': 'Campaign target completed',
  test: 'Configured destination test',
  digest: 'Daily operational digest',
};
const always = { label: 'Critical', when: () => true };
const expired = {
  label: 'Critical when expired',
  when: ({ credential }) => credential?.band === 0,
};
/** When an event is critical: the delivery asks `when`, and the settings show `label`. */
const criticalRules = {
  'content-refresh.failed': always,
  'publication.failed': always,
  'rollout.paused': always,
  'connection.failed': always,
  'certificate.expiring': expired,
  'credential.expiring': expired,
  'version.transition': {
    label: 'Critical when it fails',
    when: ({ outcome }) => outcome === 'failed',
  },
  'risk.finding': {
    label: 'Critical when the risk is critical',
    when: ({ severity }) => severity === 'critical',
  },
};
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fail = (message, status = 400) => {
  throw Object.assign(Error(message), { status });
};
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const address = z.string().max(254).email();
export const notificationSeverities = /** @type {const} */ (['info', 'warning', 'critical']);
const warnings = new Set([
  'approval.needed',
  'credential.expiring',
  'risk.finding',
  'update-health.issue',
  'update-health.fix-pending',
  'remediation.blocked',
  'content-refresh.pending',
  'drift.detected',
  'campaign.target.blocked',
]);
const severity = (event) =>
  event.severity || (event.critical ? 'critical' : warnings.has(event.type) ? 'warning' : 'info');
const matchesDestination = (destination, event, tenant) =>
  destination.enabled &&
  matchesCustomerTags(tenant, destination.customerTags) &&
  (!destination.events || destination.events.includes(event.type)) &&
  (!destination.severities || destination.severities.includes(severity(event)));
const hub = '*';
const settingsId = 'notification-hub-settings';
const signingSecret = () => randomBytes(32).toString('base64url');
const destination = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    name: z.string().trim().min(1).max(80),
    type: z.enum(['webhook', 'teams', 'slack', 'email', 'smtp']),
    revision: z.string().uuid().optional(),
    url: z.string().max(4096).optional(),
    sender: address.optional(),
    recipients: z.array(address).max(30).optional(),
    enabled: z.boolean().default(true),
    customerTags: customerTagsSchema.optional(),
    payloadVersion: z.union([z.literal(1), z.literal(2)]).optional(),
    signingEnabled: z.boolean().optional(),
    authHeaders: webhookHeadersSchema.optional(),
    events: z
      .array(z.enum(notificationEvents))
      .max(notificationEvents.length)
      .nullable()
      .optional(),
    severities: z
      .array(z.enum(notificationSeverities))
      .max(notificationSeverities.length)
      .nullable()
      .optional(),
  })
  .strict();
// Mail goes through Microsoft Graph ('email') or through the installation's mail server ('smtp').
const isMail = ({ type }) => type === 'email' || type === 'smtp';
const hubSettingsInput = z
  .object({
    privateWebhookAllowlist: privateWebhookAllowlistSchema.optional(),
    relay: z
      .object({
        type: z.literal('m365'),
        directoryId: z.string().uuid(),
        clientId: z.string().uuid(),
        sender: address,
        clientSecret: z.string().min(1).max(4096).optional(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();
const configSchema = z
  .object({
    enabled: z.boolean(),
    events: z.array(z.enum(notificationEvents)).max(notificationEvents.length),
    timezone: z.string().min(1).max(100),
    digest: z.object({ enabled: z.boolean(), time }).strict(),
    quietHours: z.object({ enabled: z.boolean(), start: time, end: time }).strict(),
    criticalOverride: z.boolean(),
    destinations: z.array(destination).max(10),
  })
  .strict();
export const notificationDefaultsSchema = configSchema.omit({ enabled: true, destinations: true });
const defaults = () => ({
  enabled: false,
  events: [...defaultNotificationEvents],
  timezone: 'UTC',
  digest: { enabled: false, time: '09:00' },
  quietHours: { enabled: false, start: '22:00', end: '07:00' },
  criticalOverride: true,
  destinations: [],
});
const destinationRevision = (d) => {
  const { signingEnabled, signingSecret, authHeaders, ...routing } = d;
  const enhanced = ['customerTags', 'payloadVersion', 'events', 'severities'];
  // Keep the hash used by pending rows created before destination options were added.
  return enhanced.some((field) => Object.hasOwn(routing, field))
    ? hash(Object.fromEntries(Object.entries(routing).sort(([a], [b]) => a.localeCompare(b))))
    : hash(routing);
};
/** The fields in the order they are stored in, because the revision above depends on it. */
const inStoredOrder = (d, stored = {}) =>
  Object.fromEntries(
    Object.keys({ ...stored, ...d })
      .filter((field) => d[field] !== undefined)
      .map((field) => [field, d[field]]),
  );
/** Whether a destination has what it needs to send, in the scope of one customer or the hub. */
const canSend = (scope, d, { relay, mailServer }) =>
  !!(d.type === 'smtp'
    ? mailServer
    : d.type !== 'email'
      ? d.url
      : scope === hub
        ? relay
        : d.sender);
/** Whether a queued or finished message belongs to the destination as it is set up now. */
const isPresentRoute = (scope, d, row, { relay, mailServer }) =>
  destinationRevision(d) === row.destinationRevision &&
  (scope !== hub || d.type !== 'email' || row.relayRevision === relay?.revision) &&
  (d.type !== 'smtp' || row.mailServerRevision === (mailServer?.revision || null));

export function publicNotificationAddress(ip) {
  if (isIP(ip) === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  // Accept global unicast only; exclude documentation, transition and special allocations.
  if (isIP(ip) === 6) {
    const s = ip.toLowerCase(),
      parts = s.split(':');
    return (
      /^[23][0-9a-f]{3}:/.test(s) &&
      !(
        parts[0] === '2001' &&
        (parseInt(parts[1] || '0', 16) < 0x200 || parseInt(parts[1], 16) === 0xdb8)
      ) &&
      parts[0] !== '2002' &&
      parts[0] !== '3fff'
    );
  }
  return false;
}
export function notificationUrl(value, policy = privateWebhookPolicy()) {
  let u;
  try {
    u = new URL(value);
  } catch {
    fail('Enter a valid HTTPS destination');
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.hash ||
    (u.port && u.port !== '443') ||
    host.endsWith('.') ||
    (!policy.allowsHost(host) &&
      ((!host.includes('.') && !isIP(host)) ||
        (isIP(host) && !publicNotificationAddress(host)) ||
        /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(host)))
  )
    fail('Use a public HTTPS destination on port 443 without credentials or fragments');
  return u;
}
/**
 * @param {string} url
 * @param {object} payload
 * @param {string} eventId
 * @param {{resolve?: typeof lookup, request?: typeof httpsRequest, beforeWrite?: () => ({signingSecret?: string, authHeaders?: {name: string, value: string}[]} | void), policy?: ReturnType<typeof privateWebhookPolicy>, signingSecret?: string, authHeaders?: {name: string, value: string}[], now?: () => number}} [options]
 */
export async function postNotification(
  url,
  payload,
  eventId,
  {
    resolve = lookup,
    request = httpsRequest,
    beforeWrite,
    policy = privateWebhookPolicy(),
    signingSecret,
    authHeaders = [],
    now = systemNow,
  } = {},
) {
  const u = notificationUrl(url, policy),
    host = u.hostname.replace(/^\[|\]$/g, '');
  let answers, dnsTimer;
  try {
    answers = isIP(host)
      ? [{ address: host, family: isIP(host) }]
      : await Promise.race([
          resolve(host, { all: true }),
          new Promise((_, reject) => {
            dnsTimer = setTimeout(() => reject(Error('Destination lookup timed out')), 15000);
          }),
        ]);
  } catch (error) {
    throw Object.assign(error, { beforeSubmission: true });
  } finally {
    clearTimeout(dnsTimer);
  }
  if (!answers.length)
    throw Object.assign(Error('Destination lookup returned no addresses'), {
      beforeSubmission: true,
    });
  if (
    answers.some(
      (a) =>
        isIP(a.address) !== a.family ||
        (!publicNotificationAddress(a.address) && !policy.allowsAddress(host, a.address)),
    )
  )
    fail('Destination does not resolve exclusively to public or allowlisted addresses');
  const selected = answers[0],
    body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 28000) fail('Notification exceeds transport size limit');
  const credentials = beforeWrite?.() || { signingSecret, authHeaders };
  const timestamp = String(Math.floor(now() / 1000));
  const signature =
    credentials.signingSecret &&
    createHmac('sha256', credentials.signingSecret).update(`${timestamp}.${body}`).digest('hex');
  return new Promise((resolve, reject) => {
    let timer;
    const req = request(
      u,
      {
        method: 'POST',
        agent: false,
        lookup: (_name, options, callback) =>
          options.all
            ? callback(null, [selected])
            : callback(null, selected.address, selected.family),
        headers: {
          ...Object.fromEntries(
            (credentials.authHeaders || []).map(({ name, value }) => [name, value]),
          ),
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'X-PackageFactory-Event-Id': eventId,
          ...(signature
            ? { 'X-FLYTIMP-Timestamp': timestamp, 'X-FLYTIMP-Signature': 'sha256=' + signature }
            : {}),
        },
        timeout: 15000,
      },
      (res) => {
        clearTimeout(timer);
        res.resume();
        res.destroy?.();
        const code = res.statusCode;
        if (code >= 200 && code < 300) resolve({ accepted: true });
        else reject(Object.assign(Error('Destination rejected notification'), { status: code }));
      },
    );
    timer = setTimeout(() => req.destroy(Error('Notification timed out')), 15000);
    req.on('timeout', () => req.destroy(Error('Notification timed out')));
    let connected = false;
    req.on('socket', (socket) => socket.once('secureConnect', () => (connected = true)));
    req.on('error', (error) => {
      clearTimeout(timer);
      reject(Object.assign(error, { beforeSubmission: !connected }));
    });
    req.end(body);
  });
}
export function notificationLocalTime(now, zone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(now))
      .map((p) => [p.type, p.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
export function notificationQuiet(config, now) {
  if (!config.quietHours.enabled) return false;
  const t = notificationLocalTime(now, config.timezone).time,
    { start, end } = config.quietHours;
  return start < end ? t >= start && t < end : t >= start || t < end;
}
export function notificationNextAllowed(config, now) {
  let next = now;
  for (let n = 0; n < 1561 && notificationQuiet(config, next); n++) next += 60000;
  return next;
}
const summary = (e) => {
  if (e.credential)
    return `${credentialLabels[e.credential.type]} ${e.credential.band ? `expires within ${e.credential.band} days` : 'expired'} (${e.credential.notAfter}).`;
  const label = e.reachesNoDevice
    ? 'Update reaches no device'
    : e.noSignedInUser
      ? 'No signed-in work account: per-user app skipped'
      : e.waiting
        ? 'Updates waiting: the application is open, or a protective condition is not met; the package log on the device names the reason'
        : labels[e.type] || 'Operational event';
  return `${label}${e.outcome ? `: ${e.outcome}` : ''}${e.resourceId ? ` (reference ${e.resourceId})` : ''}.`;
};
export function notificationPayload(type, storedEvent, storedContext = undefined) {
  const event = withoutAddressCredentials(storedEvent),
    context = withoutAddressCredentials(storedContext);
  const text = event.message
    ? `${event.message}${event.type === 'rollout.paused' ? ' Open the console to review the update.' : ''} Event ${event.id}.`
    : event.type === 'customer.report'
      ? `A patch service report is ready. Sign in to the customer portal, select customer ${event.tenantId}, and open report ${event.resourceId}.`
      : event.type === 'digest'
        ? `Daily operational digest: ${event.count} events. ${Object.entries(event.counts)
            .map(([k, v]) => `${digestLabels[k] || labels[k]}: ${v}`)
            .join('; ')}. Open the console and select customer ${event.tenantId} to review.`
        : event.type.startsWith('update-health.fix-')
          ? `${summary(event)} Open Update health in the console and select customer ${event.tenantId} to review. The evidence is intune-reported; an applied fix does not confirm device recovery. Event ${event.id}.`
          : `${summary(event)} Open the console and select customer ${event.tenantId} to review. Event ${event.id}.`;
  if (type === 'slack')
    return {
      text,
      unfurl_links: false,
      unfurl_media: false,
      blocks: [{ type: 'section', text: { type: 'plain_text', text, emoji: false } }],
    };
  if (type === 'teams')
    return {
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.adaptive',
          contentUrl: null,
          content: {
            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
            type: 'AdaptiveCard',
            version: '1.2',
            body: [{ type: 'TextBlock', text, wrap: true }],
          },
        },
      ],
    };
  return {
    schemaVersion: context ? 2 : 1,
    eventId: event.id,
    customerId: event.tenantId,
    type: event.type,
    occurredAt: event.occurredAt,
    text,
    ...(event.type.startsWith('update-health.fix-')
      ? { fixId: event.resourceId, evidenceLabel: 'intune-reported' }
      : {}),
    ...(event.counts ? { counts: event.counts } : {}),
    ...(event.credential ? { credential: event.credential } : {}),
    ...(context
      ? {
          ...context.webhook,
          severity: severity(event),
          resourceId: event.resourceId || null,
          correlationId: event.correlationId || null,
        }
      : {}),
  };
}

const retryWindow = 24 * 3600000;
const expiredMessage = 'Delivery failed after 24 hours of retries. Check the destination.';
const uncertainMessage = 'Retry limit reached. The service may have accepted the message.';
// Older rows have only a total. Treat those attempts as uncertain to avoid extra duplicates.
const uncertainCount = (row) =>
  row.uncertainAttempts === undefined
    ? row.attempts
    : row.uncertainAttempts + Number(row.status === 'sending');
// The window starts with the first attempt, however long the message waited before it.
const retryDeadline = (row, now) => (row.attempts && row.retryUntil) || now + retryWindow;
// Without a connection nothing was submitted. Node reports several addresses as one error.
const connectionFailed = (error) =>
  !!error &&
  (error.syscall === 'connect' ||
    (error.errors?.length > 0 && error.errors.every(connectionFailed)) ||
    connectionFailed(error.cause));

export class Notifications {
  constructor(
    store,
    graph,
    key,
    {
      now = store.now || systemNow,
      post = postNotification,
      mail = sendMail,
      maxAttempts = 5,
    } = {},
  ) {
    this.store = store;
    this.graph = graph;
    this.key = key;
    this.now = now;
    this.post = post;
    this.mail = mail;
    this.mailTest = { running: false, at: 0 };
    this.legacyRevisions = new Map();
    this.reachSources = new Map();
    this.healthObservations = new Map();
    this.riskObservations = new Map();
    /** @type {import('./risk-insight.js').RiskInsight | undefined} */
    this.riskInsight = undefined;
    this.credentialExpiryManaged = false;
    this.maxAttempts = maxAttempts;
    this.busy = false;
  }
  preview(tenantId, type = 'test') {
    if (!Object.hasOwn(emailEvents, type)) fail('Choose a supported email event.');
    const tenant = this.store.get('tenant', tenantId);
    if (!tenant) fail('Customer not found', 404);
    const event = {
      id: 'preview-only',
      tenantId,
      type,
      occurredAt: new Date(this.now()).toISOString(),
      ...(type === 'digest'
        ? { count: 4, counts: { 'publication.succeeded': 3, 'publication.failed': 1 } }
        : {}),
    };
    const context = notificationEmailContext(
      this.store,
      tenant,
      event,
      this.config(tenantId).timezone,
    );
    if (
      type.startsWith('publication.') ||
      ['rollout.paused', 'approval.needed', 'version.transition'].includes(type)
    )
      context.facts.splice(1, 0, ['Application', 'Example application (preview)']);
    const mail = renderNotificationEmail(event, context);
    return {
      subject: mail.subject,
      text: mail.text,
      html: mail.html.replace('cid:flytimp-brand', 'data:image/png;base64,' + context.logo),
    };
  }
  directory(tenantId) {
    return this.store.get('tenant', tenantId)?.directoryId || null;
  }
  config(tenantId) {
    const record = this.store.get('notificationConfig', tenantId, tenantId);
    return record && record.directoryId === this.directory(tenantId)
      ? JSON.parse(decrypt(record.encrypted, this.key))
      : defaults();
  }
  // Whether notifications are on for any customer, or for all customers together, without
  // reading the customer records in full.
  configured() {
    return this.store
      .prepare(
        `SELECT json_extract(c.body,'$.encrypted') AS encrypted FROM records c
         LEFT JOIN records t ON t.kind='tenant' AND t.id=c.id
         WHERE c.kind='notificationConfig' AND c.id=c.tenant AND (c.tenant=? OR t.id IS NOT NULL)
           AND json_extract(c.body,'$.directoryId') IS json_extract(t.body,'$.directoryId')`,
      )
      .all(hub)
      .some(({ encrypted }) => JSON.parse(decrypt(encrypted, this.key)).enabled);
  }
  hubSettings() {
    const record = this.store.get('notificationConfig', settingsId, hub);
    return {
      privateWebhookAllowlist: [],
      relay: null,
      mailServer: null,
      ...(record ? JSON.parse(decrypt(record.encrypted, this.key)) : {}),
    };
  }
  /** Replaces the named settings and keeps the others. */
  putHubSettings(changes) {
    this.store.put('notificationConfig', {
      id: settingsId,
      tenantId: hub,
      encrypted: encrypt(JSON.stringify({ ...this.hubSettings(), ...changes }), this.key),
    });
  }
  /** Changes with every save, so that nobody saves over settings they have not seen. */
  version(scope) {
    const record = this.store.get('notificationConfig', scope, scope);
    return hash([record?.directoryId, record?.encrypted]);
  }
  /** For administrators of the installation only. */
  mailServerView() {
    const { mailServer } = this.hubSettings();
    return {
      ...safeMailServer(mailServer),
      version: mailServer?.revision || 'none',
      destinations: [{ id: hub, name: null }, ...this.store.all('tenant')].flatMap((owner) =>
        this.config(owner.id)
          .destinations.filter(({ type }) => type === 'smtp')
          .map(({ name }) => ({ customer: owner.name, name })),
      ),
    };
  }
  /** The mail server that `version` names, or a refusal if someone changed it since. */
  expectMailServer(version) {
    const { mailServer } = this.hubSettings();
    if (version !== (mailServer?.revision || 'none'))
      fail(
        'Someone else changed the mail server in the meantime, so nothing was saved. Open it again to see the current settings.',
        409,
      );
    return mailServer;
  }
  saveMailServer({ version, ...input }, actor) {
    this.store.transaction(() => {
      const mailServer = mailServerSettings(input, this.expectMailServer(version), this.key);
      this.putHubSettings({ mailServer });
      this.store.audit(actor, '', 'notifications.mail-server.configured', {
        security: mailServer.security,
        signIn: !!mailServer.username,
      });
    });
    return this.mailServerView();
  }
  removeMailServer(version, actor) {
    this.store.transaction(() => {
      this.expectMailServer(version);
      this.putHubSettings({ mailServer: null });
      this.store.audit(actor, '', 'notifications.mail-server.removed', {});
    });
    return this.mailServerView();
  }
  /** Sends a real message with the entered values, whether they are saved or not. */
  async testMailServer({ recipient, ...input }, actor) {
    const to = z.string().trim().pipe(address).safeParse(recipient);
    if (!to.success) fail('Enter the address that receives the test message.');
    const server = mailServerSettings(input, this.hubSettings().mailServer, this.key);
    if (this.mailTest.running || this.now() - this.mailTest.at < 5000)
      fail('Wait a few seconds before the next test.', 429);
    this.mailTest = { running: true, at: this.now() };
    const id = randomUUID(),
      text =
        'This message shows that FLYTIMP can send mail through your mail server. You do not need to do anything.';
    let result;
    try {
      await this.mail(server, this.key, {
        id,
        eventId: id,
        recipients: [to.data],
        subject: 'FLYTIMP mail server test',
        text,
        html: `<p style="font-family:Arial,Helvetica,sans-serif;font-size:15px">${text}</p>`,
      });
      result = {
        accepted: true,
        message: `The mail server accepted the test message for ${to.data}.`,
      };
    } catch (error) {
      result = {
        accepted: false,
        message:
          error instanceof MailServerError ? error.message : 'The test message could not be sent.',
      };
    } finally {
      this.mailTest = { running: false, at: this.now() };
    }
    this.store.audit(actor, '', 'notifications.mail-server.tested', { accepted: result.accepted });
    return result;
  }
  safeHubSettings() {
    const { relay, privateWebhookAllowlist } = this.hubSettings();
    return {
      privateWebhookAllowlist,
      relay: relay
        ? {
            type: relay.type,
            directoryId: relay.directoryId,
            clientId: relay.clientId,
            sender: relay.sender,
            configured: true,
          }
        : null,
      customers: this.store.all('tenant').map(({ id, name, tags, directoryId }) => ({
        id,
        name,
        tags: tags || [],
        directoryId: directoryId || null,
      })),
    };
  }
  saveHubSettings(input, actor) {
    const value = hubSettingsInput.parse(input),
      old = this.hubSettings();
    let relay = old.relay;
    if (value.relay === null) relay = null;
    else if (value.relay) {
      const { clientSecret, ...details } = value.relay;
      const secretEncrypted = clientSecret
        ? encrypt(clientSecret, this.key)
        : old.relay?.directoryId === details.directoryId && old.relay?.clientId === details.clientId
          ? old.relay.secretEncrypted
          : null;
      if (!secretEncrypted) fail('Enter the relay application secret');
      relay = { ...details, secretEncrypted, revision: randomUUID() };
    }
    this.store.transaction(() => {
      this.putHubSettings({
        privateWebhookAllowlist: value.privateWebhookAllowlist ?? old.privateWebhookAllowlist,
        relay,
      });
      this.store.audit(actor, '', 'notifications.hub-settings.configured', {
        relayConfigured: !!relay,
      });
    });
    return this.safeHubSettings();
  }
  saveCustomerTags(tenantId, input, actor) {
    const { tags, expectedDirectoryId } = z
      .object({ tags: customerTagsSchema, expectedDirectoryId: z.string().nullable() })
      .strict()
      .parse(input);
    const tenant = this.store.get('tenant', tenantId);
    if (!tenant) fail('Customer not found', 404);
    if (expectedDirectoryId !== (tenant.directoryId || null))
      fail('Customer directory changed', 409);
    return this.store.transaction(() => {
      this.store.put('tenant', { ...tenant, tags });
      this.store.audit(actor, tenantId, 'notifications.customer-tags.configured', {
        count: tags.length,
      });
      return { id: tenantId, directoryId: expectedDirectoryId, tags };
    });
  }
  state(tenantId) {
    const r = this.store.get('notificationState', tenantId, tenantId);
    return r?.directoryId === this.directory(tenantId)
      ? r
      : { id: tenantId, tenantId, directoryId: this.directory(tenantId), cursor: 0 };
  }
  // Keep opaque edit tokens outside the encrypted configuration. Older servers read the
  // same destinations and compute the same delivery hashes. Legacy reads need no writes.
  editRevisions(scope, config) {
    const record = this.store.get('notificationConfig', scope, scope);
    if (!record || record.directoryId !== this.directory(scope)) return {};
    if (record.editRevisions) return record.editRevisions;
    const cached = this.legacyRevisions.get(scope);
    if (cached?.encrypted === record.encrypted) return cached.tokens;
    const tokens = Object.fromEntries(config.destinations.map((d) => [d.id, randomUUID()]));
    this.legacyRevisions.set(scope, { encrypted: record.encrypted, tokens });
    return tokens;
  }
  safeConfig(tenantId) {
    const c = this.config(tenantId),
      revisions = this.editRevisions(tenantId, c),
      settings = this.hubSettings();
    return {
      ...c,
      destinations: c.destinations.map((destination) => {
        const { url, authHeaders, signingSecret, ...d } = destination;
        return {
          ...d,
          revision: revisions[d.id],
          ...(authHeaders ? { authHeaderNames: authHeaders.map(({ name }) => name) } : {}),
          configured: canSend(tenantId, destination, settings),
          ...(url ? { host: new URL(url).hostname } : {}),
        };
      }),
    };
  }
  /** The latest messages; `current` says that a row tells about its destination as it is now. */
  history(tenantId) {
    this.reachSources.clear();
    const { destinations } = this.config(tenantId),
      settings = this.hubSettings();
    const shown = (stored) => {
      const {
          leaseUntil,
          mailServerRevision,
          destinationRevision: internalRevision,
          ...row
        } = stored,
        d = destinations.find(({ id }) => id === row.destinationId);
      if (row.status === 'pending' && row.reachesNoDevice) {
        const hold = this.reachHoldReason(
          this.store.get('notificationEvent', row.eventId, row.tenantId),
        );
        if (hold) {
          delete row.error;
          delete row.nextAttemptAt;
          row.detail = hold;
        }
      }
      // Delivery errors stored by earlier releases can quote a signed destination URL.
      return redactStoredText({
        ...row,
        current: !!d && isPresentRoute(tenantId, d, stored, settings),
      });
    };
    if (tenantId === hub)
      return this.store.db
        .prepare(
          `SELECT o.tenant, o.body FROM records o JOIN records t ON t.kind='tenant' AND t.id=o.tenant
        WHERE o.kind='notificationOutbox' AND json_extract(o.body,'$.destinationScope')='*'
        AND json_extract(o.body,'$.directoryId') IS json_extract(t.body,'$.directoryId')
        ORDER BY json_extract(o.body,'$.createdAt') DESC,o.id DESC LIMIT 200`,
        )
        .all()
        .map(({ body, tenant }) =>
          shown(this.store.decode('notificationOutbox', { body }, tenant)),
        );
    return this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='notificationOutbox' AND tenant=? AND json_extract(body,'$.directoryId') IS ? AND json_extract(body,'$.destinationScope') IS NULL ORDER BY json_extract(body,'$.createdAt') DESC,id DESC LIMIT 200",
      )
      .all(tenantId, this.directory(tenantId))
      .map(({ body }) => shown(this.store.decode('notificationOutbox', { body }, tenantId)));
  }
  view(tenantId) {
    const config = this.safeConfig(tenantId),
      { mailServer } = this.hubSettings();
    return {
      directoryId: this.directory(tenantId),
      version: this.version(tenantId),
      config,
      timezones: [
        'UTC',
        ...[...new Set([...Intl.supportedValuesOf('timeZone'), config.timezone])]
          .filter((zone) => zone !== 'UTC')
          .sort(),
      ],
      eventTypes: notificationEvents,
      criticalEvents: Object.fromEntries(
        Object.entries(criticalRules).map(([type, { label }]) => [type, label]),
      ),
      severities: notificationSeverities,
      mailServer: { configured: !!mailServer, sender: mailServer?.senderAddress || null },
      ...(tenantId === hub ? { tenantId: hub } : {}),
      history: this.history(tenantId),
      pendingDigest: this.pendingDigest(tenantId).length,
      semantics:
        'Accepted by provider; delivery is at least once. A provider may deliver duplicates after an uncertain response. No historical audit replay on first enable.',
    };
  }
  /** A caller that names the version it has seen is refused once the settings are others. */
  expectVersion(scope, version) {
    if (version !== undefined && version !== this.version(scope))
      throw Object.assign(Error('Someone else saved these settings at the same time. Try again.'), {
        status: 409,
        code: 'NOTIFICATIONS_CHANGED',
      });
  }
  /** With `version`, only the settings it stands for are replaced. */
  save(tenantId, { version, ...input }, actor) {
    const signingSecrets = this.store.transaction(() => {
      this.expectVersion(tenantId, version);
      return this.replaceConfig(tenantId, input, actor);
    });
    return {
      ...this.view(tenantId),
      ...(Object.keys(signingSecrets).length ? { signingSecrets } : {}),
    };
  }
  /** Returns the signing secrets it created. */
  replaceConfig(tenantId, input, actor) {
    const old = this.config(tenantId),
      revisions = this.editRevisions(tenantId, old),
      settings = this.hubSettings(),
      value =
        /** @type {Omit<z.infer<typeof configSchema>, 'destinations'> & {destinations: (z.infer<typeof destination> & {signingSecret?: string})[]}} */ (
          configSchema.parse(input)
        );
    const secrets = Object.create(null);
    const isHub = tenantId === hub;
    if (isHub && value.digest.enabled) fail('MSP destinations receive individual events');
    try {
      notificationLocalTime(this.now(), value.timezone);
    } catch {
      fail('Choose a valid IANA time zone, for example Europe/Berlin');
    }
    if (value.quietHours.enabled && value.quietHours.start === value.quietHours.end)
      fail('Quiet hours must have different start and end times');
    if (new Set(value.destinations.map((d) => d.id)).size !== value.destinations.length)
      fail('Destination identifiers must be unique');
    for (const d of value.destinations) {
      if (d.revision !== undefined && d.revision !== revisions[d.id])
        throw Object.assign(
          Error('Someone else changed this destination. Reload it and try again.'),
          {
            status: 409,
            code: 'NOTIFICATIONS_CHANGED',
          },
        );
      delete d.revision;
      const previous = old.destinations.find((p) => p.id === d.id && p.type === d.type);
      if (!isHub && d.customerTags) fail('Customer tags apply only to MSP destinations');
      for (const field of ['events', 'severities']) {
        if (d[field] === undefined && previous?.[field] !== undefined) d[field] = previous[field];
        if (d[field] === null) delete d[field];
      }
      if (isHub && d.customerTags === undefined && previous?.customerTags !== undefined)
        d.customerTags = previous.customerTags;
      if (d.type !== 'webhook' && (d.payloadVersion || d.signingEnabled || d.authHeaders))
        fail('Payload versions, signing and custom headers apply only to generic webhooks');
      if (d.type === 'smtp') {
        if (!d.recipients?.length) fail('Email needs at least one recipient');
        // A destination that lost its mail server stays editable; it is shown as not working.
        if (d.enabled && !previous?.enabled && !settings.mailServer)
          throw Object.assign(
            Error('Email needs a mail server. An administrator can set it up under Notifications.'),
            { status: 409, code: 'MAIL_SERVER_REQUIRED' },
          );
        delete d.sender;
        delete d.url;
      } else if (d.type === 'email') {
        if ((!isHub && !d.sender) || !d.recipients?.length)
          fail('Email needs a sender mailbox and at least one recipient');
        if (isHub) {
          if (d.enabled && !settings.relay) fail('Configure the MSP email relay first');
          delete d.sender;
        }
        delete d.url;
      } else {
        d.url = d.url || previous?.url;
        if (!d.url) fail('Enter the destination URL');
        notificationUrl(
          d.url,
          d.type === 'webhook' ? privateWebhookPolicy(settings.privateWebhookAllowlist) : undefined,
        );
        if (d.type === 'webhook') {
          const sameUrl = d.url === previous?.url;
          if (d.payloadVersion === undefined && previous?.payloadVersion !== undefined)
            d.payloadVersion = previous.payloadVersion;
          d.signingEnabled ??= previous?.signingEnabled;
          d.authHeaders ??= sameUrl ? previous?.authHeaders : undefined;
          if (d.signingEnabled) {
            d.signingSecret = sameUrl ? previous?.signingSecret : undefined;
            if (!d.signingSecret) secrets[d.id] = d.signingSecret = signingSecret();
          }
          // JSON storage omits undefined keys; revisions must be stable across a read.
          if (d.signingEnabled === undefined) delete d.signingEnabled;
          if (d.authHeaders === undefined) delete d.authHeaders;
        }
        delete d.sender;
        delete d.recipients;
      }
    }
    value.destinations = value.destinations.map((d) =>
      inStoredOrder(
        d,
        old.destinations.find(({ id }) => id === d.id),
      ),
    );
    if (value.enabled && !value.destinations.some((d) => d.enabled))
      fail('Enable a destination before enabling notifications');
    // Notifications that are on stay on when their mail server goes away; the page shows it.
    if (
      value.enabled &&
      !old.enabled &&
      !value.destinations.some((d) => d.enabled && canSend(tenantId, d, settings))
    )
      fail('No destination can send yet. Set up the mail server or enable another destination');
    this.store.put('notificationConfig', {
      id: tenantId,
      tenantId,
      directoryId: this.directory(tenantId),
      editRevisions: Object.fromEntries(
        value.destinations.map((d) => {
          const previous = old.destinations.find((p) => p.id === d.id);
          return [
            d.id,
            JSON.stringify(d) === JSON.stringify(previous) ? revisions[d.id] : randomUUID(),
          ];
        }),
      ),
      encrypted: encrypt(JSON.stringify(value), this.key),
    });
    if (isHub && !old.enabled && value.enabled) {
      const cursor = this.store.db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM audit').get().n;
      this.store.put('notificationState', {
        ...this.state(hub),
        cursor,
        enabledAt: new Date(this.now()).toISOString(),
      });
    } else if (
      !isHub &&
      (!this.store.get('notificationState', tenantId, tenantId) || (!old.enabled && value.enabled))
    ) {
      const cursor = this.store.db
        .prepare('SELECT COALESCE(MAX(seq),0) AS n FROM audit WHERE tenant=?')
        .get(tenantId).n;
      const state = this.state(tenantId);
      const observationCursor = this.config(hub).enabled
        ? Math.max(state.cursor, this.state(hub).cursor)
        : cursor;
      this.store.put('notificationState', {
        ...state,
        cursor: observationCursor,
        localStartedAtSeq: cursor,
        ...(value.enabled ? { enabledAt: new Date(this.now()).toISOString() } : {}),
      });
    }
    for (const row of (isHub
      ? this.store.all('notificationOutbox')
      : this.store.all('notificationOutbox', tenantId)
    ).filter(
      (r) =>
        ['pending', 'sending'].includes(r.status) &&
        (isHub ? r.destinationScope === hub : !r.destinationScope),
    )) {
      const d = value.destinations.find((d) => d.id === row.destinationId && d.enabled);
      if (
        (!old.enabled && value.enabled && row.eventType !== 'test') ||
        row.directoryId !== this.directory(row.tenantId) ||
        !d ||
        destinationRevision(d) !== row.destinationRevision
      )
        this.store.put('notificationOutbox', {
          ...row,
          status: 'cancelled',
          finalizedAt: new Date(this.now()).toISOString(),
          error:
            !old.enabled && value.enabled
              ? 'Notifications re-enabled; older alerts cancelled'
              : 'Destination configuration changed',
        });
    }
    if (!old.enabled && value.enabled)
      for (const event of this.pendingDigest(tenantId))
        this.store.put('notificationEvent', {
          ...event,
          digestPending: false,
          cancelledAt: new Date(this.now()).toISOString(),
        });
    if (value.enabled && !value.digest.enabled)
      for (const event of this.store
        .all('notificationEvent', tenantId)
        .filter((e) => e.digestPending && e.directoryId === this.directory(tenantId))) {
        this.enqueue(event, value);
        this.store.put('notificationEvent', { ...event, digestPending: false });
      }
    this.store.audit(actor, tenantId, 'notifications.configured', {
      enabled: value.enabled,
      destinationCount: value.destinations.length,
    });
    return secrets;
  }
  routing(tenantId, type, auditSequence = undefined, occurredAt = undefined) {
    const local = this.config(tenantId),
      global = this.config(hub);
    const afterEnable = (scope) => !occurredAt || occurredAt >= (this.state(scope).enabledAt || '');
    return {
      local:
        local.enabled &&
        local.events.includes(type) &&
        afterEnable(tenantId) &&
        (auditSequence === undefined ||
          auditSequence > (this.state(tenantId).localStartedAtSeq || 0))
          ? local
          : null,
      global:
        global.enabled &&
        global.events.includes(type) &&
        afterEnable(hub) &&
        (auditSequence === undefined || auditSequence > this.state(hub).cursor)
          ? global
          : null,
    };
  }
  rotateSigningSecret(scope, destinationId, actor, version = undefined) {
    this.expectVersion(scope, version);
    const config = this.config(scope);
    const d = config.destinations.find(
      (d) => d.id === destinationId && d.type === 'webhook' && d.signingEnabled,
    );
    if (!d) fail('Signed webhook destination not found', 404);
    d.signingSecret = signingSecret();
    const revision = randomUUID();
    this.store.transaction(() => {
      this.store.put('notificationConfig', {
        id: scope,
        tenantId: scope,
        directoryId: this.directory(scope),
        editRevisions: { ...this.editRevisions(scope, config), [destinationId]: revision },
        encrypted: encrypt(JSON.stringify(config), this.key),
      });
      this.store.audit(actor, scope, 'notifications.signing-secret.rotated', { destinationId });
    });
    return { signingSecret: d.signingSecret, version: this.version(scope), revision };
  }
  enqueue(event, config, targetId = undefined, scope = event.tenantId) {
    const tenant = this.store.get('tenant', event.tenantId);
    for (const d of config.destinations.filter((d) =>
      targetId
        ? d.enabled && d.id === targetId
        : event.type === 'digest'
          ? d.enabled
          : matchesDestination(d, event, tenant),
    )) {
      const isHub = scope === hub;
      const id = hash(isHub ? [event.id, hub, d.id] : [event.id, d.id]);
      if (this.store.get('notificationOutbox', id, event.tenantId)) continue;
      this.store.put('notificationOutbox', {
        id,
        tenantId: event.tenantId,
        directoryId: event.directoryId,
        eventId: event.id,
        eventType: event.type,
        ...(event.waiting ? { waiting: true } : {}),
        ...(event.noSignedInUser ? { noSignedInUser: true } : {}),
        ...(event.reachesNoDevice ? { reachesNoDevice: true } : {}),
        destinationId: d.id,
        destinationName: d.name,
        destinationType: d.type,
        destinationRevision: destinationRevision(d),
        ...(isHub ? { destinationScope: hub } : {}),
        ...(isHub && d.type === 'email'
          ? { relayRevision: this.hubSettings().relay?.revision || null }
          : {}),
        ...(d.type === 'smtp'
          ? { mailServerRevision: this.hubSettings().mailServer?.revision || null }
          : {}),
        status: 'pending',
        attempts: 0,
        nextAttemptAt: this.now(),
        createdAt: new Date(this.now()).toISOString(),
      });
    }
  }
  reportReady(tenantId, reportId, revision, destinationIds) {
    const config = this.config(tenantId);
    if (!config.enabled) return;
    const id = hash([tenantId, this.directory(tenantId), 'customer.report', reportId]);
    this.store.transaction(() => {
      const event =
        this.store.get('notificationEvent', id, tenantId) ||
        this.store.put('notificationEvent', {
          id,
          tenantId,
          directoryId: this.directory(tenantId),
          type: 'customer.report',
          resourceId: reportId,
          reportPolicyRevision: revision,
          occurredAt: new Date(this.now()).toISOString(),
          critical: false,
        });
      for (const target of destinationIds) this.enqueue(event, config, target);
    });
  }
  /**
   * @param tenantId
   * @param type
   * @param sourceId
   * @param {{resourceId?: string, occurredAt?: string, outcome?: string, waiting?: boolean, noSignedInUser?: boolean, reachesNoDevice?: boolean, issueIncidentId?: string, message?: string, credential?: {type: string, band: number, notAfter: string}, correlationId?: string, auditSequence?: number, severity?: string, riskContext?: {application?: string, version?: string, deviceCount?: number}}} [options]
   */
  emit(
    tenantId,
    type,
    sourceId,
    {
      resourceId = '',
      occurredAt = new Date(this.now()).toISOString(),
      outcome,
      waiting,
      noSignedInUser,
      reachesNoDevice,
      issueIncidentId,
      message,
      credential,
      correlationId,
      auditSequence,
      severity: reportedSeverity,
      riskContext,
    } = {},
  ) {
    if (!notificationEvents.includes(type)) return;
    if (!this.store.get('tenant', tenantId)) return;
    const { local, global } = this.routing(
      tenantId,
      type,
      auditSequence,
      type === 'campaign.target.completed' ? occurredAt : undefined,
    );
    if (!local && !global) return;
    const id = hash([tenantId, this.directory(tenantId), type, sourceId]);
    if (this.store.get('notificationEvent', id, tenantId)) return;
    // Only identifiers, fixed messages and the sentence about a stopped update leave the service;
    // never serialize source records or errors.
    resourceId = /^[a-zA-Z0-9:._~-]{1,200}$/.test(resourceId) ? resourceId : '';
    outcome = ['completed', 'failed'].includes(outcome) ? outcome : undefined;
    const isCritical = !!criticalRules[type]?.when({
      credential,
      outcome,
      severity: reportedSeverity,
    });
    if (!correlationId && resourceId && type.startsWith('rollout.'))
      correlationId = hash([tenantId, this.directory(tenantId), 'rollout', resourceId]);
    this.store.transaction(() => {
      const e = this.store.put('notificationEvent', {
        id,
        tenantId,
        directoryId: this.directory(tenantId),
        type,
        resourceId,
        occurredAt,
        outcome,
        ...(waiting && type === 'update-health.issue' ? { waiting: true } : {}),
        ...(noSignedInUser && type === 'update-health.issue' ? { noSignedInUser: true } : {}),
        ...(reachesNoDevice && type === 'update-health.issue' ? { reachesNoDevice: true } : {}),
        ...(issueIncidentId && type === 'update-health.issue' ? { issueIncidentId } : {}),
        ...(message ? { message } : {}),
        critical: isCritical,
        ...(notificationSeverities.some((value) => value === reportedSeverity)
          ? { severity: reportedSeverity }
          : {}),
        ...(type === 'risk.finding' && riskContext
          ? {
              riskContext: {
                application: clipText(riskContext.application, 200),
                version: clipText(riskContext.version, 200),
                deviceCount:
                  Number.isSafeInteger(riskContext.deviceCount) && riskContext.deviceCount >= 0
                    ? riskContext.deviceCount
                    : null,
              },
            }
          : {}),
        ...(credential ? { credential } : {}),
        ...(correlationId ? { correlationId } : {}),
        digestPending: !!(local?.digest.enabled && !(isCritical && local.criticalOverride)),
      });
      if (local && !e.digestPending) this.enqueue(e, local);
      if (global) this.enqueue(e, global, undefined, hub);
    });
  }
  /** With `version`, it goes only to the destination as the caller has seen it. */
  test(scope, destinationId, actor, tenantId = scope, version = undefined) {
    this.expectVersion(scope, version);
    const c = this.config(scope),
      d = c.destinations.find((d) => d.id === destinationId && d.enabled);
    if (!d) fail('Enabled configured destination not found', 404);
    const tenant = this.store.get('tenant', tenantId);
    if (!tenant || !matchesCustomerTags(tenant, d.customerTags))
      fail('Customer not found for this destination', 404);
    const latest = this.store
      .all('notificationOutbox', scope === hub ? undefined : tenantId)
      .filter(
        (r) =>
          r.eventType === 'test' &&
          (scope === hub ? r.destinationScope === hub : !r.destinationScope),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (latest && this.now() - Date.parse(latest.createdAt) < 30000)
      fail('Wait 30 seconds before another destination test', 429);
    this.store.transaction(() => {
      const e = this.store.put('notificationEvent', {
        id: randomUUID(),
        tenantId,
        directoryId: this.directory(tenantId),
        type: 'test',
        occurredAt: new Date(this.now()).toISOString(),
        critical: true,
      });
      this.enqueue(e, c, destinationId, scope);
      this.store.audit(actor, scope, 'notifications.test.queued', { destinationId });
    });
    return this.view(scope);
  }
  observe(tenant) {
    const c = this.config(tenant.id);
    const global = this.config(hub);
    if (!c.enabled && !global.enabled) return;
    let state = this.state(tenant.id);
    if (!c.enabled) state.cursor = Math.max(state.cursor, this.state(hub).cursor);
    const actions = {
      'publish.succeeded': 'publication.succeeded',
      'publish.failed': 'publication.failed',
      'ring.failed': 'rollout.paused',
      'rollout.pause': 'rollout.paused',
      'rollout.resume': 'rollout.recovered',
      'rollout.stopped': 'rollout.paused',
      'ring.breaker.paused': 'rollout.paused',
      'transition.completed': 'version.transition',
      'transition.failed': 'version.transition',
      'transition.planning.failed': 'version.transition',
    };
    const rows = this.store.db
      .prepare(
        'SELECT seq,at,action,detail FROM audit WHERE tenant=? AND seq>? ORDER BY seq LIMIT 1000',
      )
      .all(tenant.id, state.cursor);
    for (const row of rows) {
      let detail = {};
      try {
        detail = JSON.parse(row.detail);
      } catch {}
      // Cancelling a rollout is news only when it decides about a stopped update.
      const type =
        actions[row.action] ||
        (row.action === 'rollout.cancel' && detail.message ? 'rollout.recovered' : undefined);
      const sentence = type?.startsWith('rollout.') && detail.message;
      // A stop belongs to the directory it was made in.
      if (type && (!sentence || detail.directoryId === tenant.directoryId)) {
        const resourceId =
          detail.transitionId || detail.jobId || detail.rolloutId || detail.recipeId || '';
        this.emit(tenant.id, type, `audit:${row.seq}`, {
          resourceId,
          auditSequence: row.seq,
          ...(type.startsWith('rollout.') && resourceId
            ? { correlationId: hash([tenant.id, tenant.directoryId, 'rollout', resourceId]) }
            : {}),
          // Channels can serve several customers, so the sentence names this one.
          message: sentence && `${tenant.name}: ${sentence}`,
          occurredAt: row.at,
          outcome: row.action.startsWith('transition.')
            ? row.action.endsWith('.failed')
              ? 'failed'
              : 'completed'
            : undefined,
        });
      }
      state.cursor = row.seq;
    }
    this.store.put('notificationState', state);
    const observe = (kind, id, value, type, resourceId, options = {}, resolvedType = undefined) => {
      const key = hash([tenant.id, this.directory(tenant.id), kind, id]),
        old = this.store.get('notificationObservation', key, tenant.id);
      if (value === undefined && old) return;
      value ??= '';
      if (old?.value === value || (!old && !value && kind.startsWith('update-health'))) return;
      const sequence = (old?.sequence || 0) + 1;
      const { silent, ...details } = options;
      const correlationId =
        silent?.correlationId ||
        (old?.value && !value
          ? old.correlationId || hash([key, old.sequence])
          : hash([key, sequence]));
      if (silent) {
        /* Another observation already stands for the same condition. */
      } else if (value)
        this.emit(tenant.id, type, `${key}:${sequence}`, { resourceId, correlationId, ...details });
      else if (old?.value && resolvedType)
        this.emit(tenant.id, resolvedType, `${key}:${sequence}`, {
          resourceId,
          correlationId,
          ...details,
        });
      this.store.put('notificationObservation', {
        id: key,
        tenantId: tenant.id,
        directoryId: this.directory(tenant.id),
        value,
        sequence,
        correlationId,
      });
    };
    observe(
      'connection',
      tenant.id,
      tenant.connectionStatus === 'error'
        ? 'error'
        : tenant.connectionStatus === 'connected'
          ? ''
          : undefined,
      'connection.failed',
      tenant.id,
      {},
      'connection.recovered',
    );
    const remediation = this.store.get('remediationState', tenant.id, tenant.id);
    observe(
      'remediation',
      tenant.id,
      tenant.directoryId && remediation?.directoryId === tenant.directoryId
        ? remediation.state === 'blocked'
          ? 'blocked'
          : remediation.state === 'active'
            ? ''
            : undefined
        : undefined,
      'remediation.blocked',
      tenant.id,
      {},
      'remediation.recovered',
    );
    this.observeHealth(tenant, observe);
    this.observeRisk(tenant);
    for (const stored of this.store.all('rollout', tenant.id)) {
      const rollout = currentResults(stored, tenant.directoryId),
        due = approvalDue(rollout, this.now()),
        ring = rollout.rings?.find((r) => r.status !== 'assigned');
      observe(
        'approval',
        rollout.id,
        due !== null
          ? `${due}`
          : ring?.approvedAt ||
              ['completed', 'cancelled'].includes(rollout.status) ||
              // Until the stage before is judged, nothing is known about the approval.
              (rollout.status === 'active' && stageToCheck(rollout, this.now()) === null)
            ? ''
            : undefined,
        'approval.needed',
        rollout.id,
        {},
        'approval.resolved',
      );
    }
    this.observeDriftAndCampaigns(tenant, observe);
    const signing = tenant.settings?.codeSigning;
    if (
      !this.credentialExpiryManaged &&
      signing?.enabled &&
      (!state.certificateCheckedAt || this.now() - state.certificateCheckedAt >= 3600000)
    ) {
      this.store.put('notificationState', {
        ...this.state(tenant.id),
        certificateCheckedAt: this.now(),
      });
      for (const b of this.store.all('build', tenant.id)) {
        const s = b.codeSigning;
        if (
          !s?.enabled ||
          s.certificateThumbprint !== signing.certificateThumbprint ||
          !Number.isFinite(Date.parse(s.certificateExpiresAt))
        )
          continue;
        const days = (Date.parse(s.certificateExpiresAt) - this.now()) / 86400000,
          band = days <= 0 ? 0 : days <= 7 ? 7 : days <= 14 ? 14 : 30;
        if (days <= 30)
          this.emit(
            tenant.id,
            'certificate.expiring',
            signingExpirySourceId(s.certificateThumbprint, s.certificateExpiresAt, band),
            { credential: { type: 'code-signing', band, notAfter: s.certificateExpiresAt } },
          );
      }
    }
  }
  observeRisk(tenant) {
    const { local, global } = this.routing(tenant.id, 'risk.finding');
    if (!this.riskInsight || (!local && !global)) return;
    const directoryId = this.directory(tenant.id);
    const then = this.riskObservations.get(tenant.id);
    if (then?.directoryId === directoryId && this.now() < then.nextAt) return;
    // Findings that automatic updates are already resolving are sent only if they outlast that.
    const all = this.riskInsight.findings(tenant.id);
    const findings = this.riskInsight.notificationFindings(tenant.id, all);
    const delivery =
      findings.length &&
      riskDelivery({
        findings: all,
        subscriptions: this.store.all('subscription', tenant.id),
        publications: this.store.all('publication', tenant.id),
        blockedRecipes: unresolvedSourceRecipes(
          this.store.all('sourceIssue', tenant.id),
          this.now(),
        ),
        stalls: () => updateStalls(this.store, tenant, { now: this.now() }),
        evidence: deliveryEvidence(this.store, tenant, this.now()),
        now: this.now(),
      });
    for (const finding of findings) {
      if (delivery(finding).handled) continue;
      const id = hash([tenant.id, directoryId, 'risk.finding', finding.notificationId]);
      if (this.store.get('notificationObservation', id, tenant.id)) continue;
      this.emit(tenant.id, 'risk.finding', finding.notificationId, {
        resourceId: finding.recipeId || finding.id,
        severity: finding.severity,
        riskContext: {
          application: finding.application,
          version: finding.version,
          deviceCount: finding.deviceCount,
        },
      });
      this.store.put('notificationObservation', {
        id,
        tenantId: tenant.id,
        directoryId,
        value: finding.notificationId,
        riskFinding: true,
      });
    }
    this.riskObservations.set(tenant.id, { directoryId, nextAt: this.now() + 15 * 60000 });
  }
  observeDriftAndCampaigns(tenant, observe) {
    const directoryId = tenant.directoryId || null;
    const drift = this.routing(tenant.id, 'drift.detected');
    const driftResolved = this.routing(tenant.id, 'drift.resolved');
    if (
      directoryId &&
      (drift.local || drift.global || driftResolved.local || driftResolved.global)
    ) {
      const latest = new Map();
      for (const snapshot of this.store.all('desiredSnapshot', tenant.id)) {
        if (snapshot.directoryId !== directoryId || !Array.isArray(snapshot.diff)) continue;
        if (
          !latest.has(snapshot.appId) ||
          snapshot.createdAt > latest.get(snapshot.appId).createdAt
        )
          latest.set(snapshot.appId, snapshot);
      }
      for (const snapshot of latest.values()) {
        const diff = snapshot.diff;
        const confirmed = diff.some((row) => ['added', 'removed', 'changed'].includes(row.status));
        const inSync =
          diff.some((row) => row.status === 'in sync') &&
          diff.every((row) => ['in sync', 'unmanaged'].includes(row.status));
        observe(
          'drift',
          snapshot.appId,
          confirmed ? 'drift' : inSync ? '' : undefined,
          'drift.detected',
          snapshot.appId,
          { occurredAt: snapshot.createdAt },
          'drift.resolved',
        );
      }
    }
    const campaignRoutes = [
      'campaign.target.blocked',
      'campaign.target.recovered',
      'campaign.target.completed',
    ].map((type) => this.routing(tenant.id, type));
    if (!campaignRoutes.some(({ local, global }) => local || global)) return;
    for (const target of this.store.all('campaignTarget', tenant.id)) {
      if ((target.directoryId || null) !== directoryId) continue;
      const problem = ['failed', 'blocked'].includes(target.status);
      const recovered = ['running', 'pending', 'waiting', 'completed'].includes(target.status);
      observe(
        'campaign-problem',
        target.id,
        problem ? 'blocked' : recovered ? '' : undefined,
        'campaign.target.blocked',
        target.id,
        {},
        'campaign.target.recovered',
      );
      const completedAt = target.completedAt || target.checkpoints?.configure?.completedAt;
      if (target.status === 'completed' && completedAt)
        this.emit(tenant.id, 'campaign.target.completed', target.id, {
          resourceId: target.id,
          occurredAt: completedAt,
        });
    }
  }
  observeCredentialExpiries(tenantId, rows) {
    const state = this.state(tenantId);
    const previous = new Set(state.credentialExpiryKeys || []);
    const active = [];
    for (const { key, type, band, notAfter, sourceId = key } of rows) {
      const event = type === 'code-signing' ? 'certificate.expiring' : 'credential.expiring';
      const { local, global } = this.routing(tenantId, event);
      if (!local && !global) continue;
      active.push(key);
      if (!previous.has(key))
        this.emit(tenantId, event, sourceId, { credential: { type, band, notAfter } });
    }
    if (active.length !== previous.size || active.some((key) => !previous.has(key)))
      this.store.put('notificationState', {
        ...this.state(tenantId),
        credentialExpiryKeys: active,
      });
  }
  observeHealth(tenant, observe) {
    const revision = this.store.revisions([
      'updateHealthIssue',
      'updateHealthFix',
      'notificationConfig',
    ]);
    const cached = this.healthObservations.get(tenant.id);
    if (
      cached?.revision === revision &&
      cached.directoryId === tenant.directoryId &&
      this.now() < cached.expiresAt
    )
      return;
    const issues = this.store.all('updateHealthIssue', tenant.id),
      issuesById = new Map();
    for (const issue of issues) {
      issuesById.set(issue.id, issue);
      if (issue.previousId) issuesById.set(issue.previousId, issue);
    }
    let expiresAt = Infinity;
    // Every version of a skipped per-user app has its own issue. Together they send one alert, and
    // one recovery when the last of them ends.
    const observedValue = (issue) =>
      this.store.get(
        'notificationObservation',
        hash([tenant.id, this.directory(tenant.id), 'update-health', issue.previousId || issue.id]),
        tenant.id,
      );
    const alreadyObserved = (issue) => {
      if (issue.class !== skippedAppClass) return undefined;
      for (const other of issues)
        if (
          other.id !== issue.id &&
          other.class === skippedAppClass &&
          other.directoryId === issue.directoryId &&
          other.status !== 'dismissed' &&
          skipConditionId(other) === skipConditionId(issue)
        ) {
          const observation = observedValue(other);
          if (observation?.value) return { correlationId: observation.correlationId };
        }
      return undefined;
    };
    // An app that a newer version replaced stops reporting. That alone is not a recovery: the newer
    // version may be skipped as well, which its own reports show later.
    const replacedAt = (issue) =>
      issue.class === skippedAppClass &&
      issue.status === 'resolved' &&
      observedValue(issue)?.value &&
      this.store
        .all('publication', tenant.id)
        .some(
          (row) =>
            row.recipeId === issue.recipeId &&
            row.appId &&
            !row.deletedAt &&
            compareVersions(row.version, issue.version) > 0,
        )
        ? Date.parse(issue.lastSeenAt) + skipConditionGapMs
        : 0;
    // Record continuing issues before the ended ones of the same condition.
    for (const issue of [...issues].sort(
      (a, b) => Number(b.status === 'open') - Number(a.status === 'open'),
    )) {
      if (!tenant.directoryId || issue.directoryId !== tenant.directoryId) continue;
      // A pause is not a recovery. Resuming continues the incident that was already sent.
      if (issue.resolutionReason === 'updates-paused') continue;
      // During a pause a new one cannot be sent. It is observed after the pause, if it persists.
      if (
        issue.class === 'reaches-no-device' &&
        issue.status === 'open' &&
        automaticUpdatesPaused(
          this.store.get('subscription', `${tenant.id}:${issue.recipeId}`, tenant.id),
        )
      )
        continue;
      // Only record a new observation once a usable report confirms the failure.
      // An existing observation already accounts for that incident, even during a reporting gap.
      if (issue.status !== 'resolved' && !hasCurrentFailure(issue, tenant.directoryId, this.now()))
        continue;
      const silent = alreadyObserved(issue);
      const waitUntil = silent ? 0 : replacedAt(issue);
      if (waitUntil > this.now()) {
        expiresAt = Math.min(expiresAt, waitUntil);
        continue;
      }
      observe(
        'update-health',
        issue.previousId || issue.id,
        issue.status === 'open'
          ? issue.incidentId && !issue.incidentId.startsWith('legacy:')
            ? issue.class === 'reaches-no-device'
              ? issue.incidentId
              : hash([issue.fingerprint, issue.incidentId])
            : issue.fingerprint
          : '',
        'update-health.issue',
        issue.id,
        {
          waiting: issue.class === 'waiting',
          noSignedInUser: issue.class === 'no-signed-in-user',
          reachesNoDevice: issue.class === 'reaches-no-device',
          issueIncidentId: issue.incidentId,
          silent,
        },
        'update-health.resolved',
      );
    }
    for (const fix of this.store.all('updateHealthFix', tenant.id)) {
      if (!tenant.directoryId || fix.directoryId !== tenant.directoryId) continue;
      // Settled fixes never need an issue lookup. Clear any prior pending observation
      // once, retaining its sequence for notification de-duplication.
      const issue = fix.status === 'proposed' ? issuesById.get(fix.issueId) : null;
      if (fix.status === 'proposed' && Date.parse(fix.expiresAt) > this.now())
        expiresAt = Math.min(expiresAt, Date.parse(fix.expiresAt));
      observe(
        'update-health-fix-pending',
        fix.id,
        fix.status === 'proposed' &&
          issue?.status === 'open' &&
          issue.directoryId === tenant.directoryId &&
          issue.fingerprint === fix.issueFingerprint &&
          (!issue.incidentId ||
            (fix.issueIncidentId
              ? fix.issueIncidentId === issue.incidentId
              : !issue.incidentStartedAt ||
                Date.parse(fix.createdAt) >= Date.parse(issue.incidentStartedAt))) &&
          Date.parse(fix.expiresAt) > this.now()
          ? fix.issueFingerprint
          : '',
        'update-health.fix-pending',
        fix.id,
      );
      observe(
        'update-health-fix-applied',
        fix.id,
        fix.status === 'applied' ? fix.appliedAt : '',
        'update-health.fix-applied',
        fix.id,
      );
    }
    this.healthObservations.set(tenant.id, {
      revision,
      directoryId: tenant.directoryId,
      expiresAt,
    });
  }
  digest(tenantId) {
    const c = this.config(tenantId),
      state = this.state(tenantId),
      local = notificationLocalTime(this.now(), c.timezone);
    if (
      !c.enabled ||
      !c.digest.enabled ||
      local.time < c.digest.time ||
      state.digestDate === local.date
    )
      return;
    const pending = this.pendingDigest(tenantId);
    if (!pending.length) return;
    const directoryId = this.directory(tenantId);
    const inactiveApps = pending.some((event) => event.type === 'update-health.issue')
      ? inactiveReportingApps(this.store, { id: tenantId, directoryId }, this.now())
      : undefined;
    this.store.transaction(() => {
      const events = pending.filter((event) => {
        if (this.isOpenHealthEvent(event, inactiveApps)) return true;
        if (!this.reachHoldReason(event))
          this.store.put('notificationEvent', { ...event, digestPending: false });
        return false;
      });
      if (!events.length) return;
      const counts = {};
      for (const e of events) counts[e.type] = (counts[e.type] || 0) + 1;
      const e = this.store.put('notificationEvent', {
        id: hash([tenantId, directoryId, 'digest', local.date]),
        tenantId,
        directoryId,
        type: 'digest',
        count: events.length,
        counts,
        occurredAt: new Date(this.now()).toISOString(),
      });
      this.enqueue(e, {
        ...c,
        destinations: c.destinations.filter((destination) =>
          events.some((event) =>
            matchesDestination(destination, event, this.store.get('tenant', tenantId)),
          ),
        ),
      });
      for (const event of events)
        this.store.put('notificationEvent', { ...event, digestPending: false, digestId: e.id });
      this.store.put('notificationState', { ...this.state(tenantId), digestDate: local.date });
    });
  }
  healthIssue(event) {
    const issue =
      this.store.get('updateHealthIssue', event.resourceId, event.tenantId) ||
      this.store
        .all('updateHealthIssue', event.tenantId)
        .find(
          (row) => row.directoryId === event.directoryId && row.previousId === event.resourceId,
        );
    if (issue?.directoryId !== event.directoryId) return;
    const sameIncident = event.issueIncidentId
      ? event.issueIncidentId === issue.incidentId
      : !(Date.parse(issue.incidentStartedAt) > Date.parse(event.occurredAt));
    return sameIncident ? issue : undefined;
  }
  reachSource(event, issue) {
    if (!this.store.get('recipe', issue.recipeId, event.tenantId)) return null;
    const { tenantId, directoryId } = event;
    // Keep the index for this pass, but invalidate it even during an awaited send.
    const revision = this.store.revisions(['publication', 'deploymentReportRetention']);
    const external = this.store.prepare('PRAGMA data_version').get().data_version;
    let index = this.reachSources.get(tenantId);
    if (
      !index ||
      index.revision !== revision ||
      index.external !== external ||
      index.directoryId !== directoryId
    ) {
      const gone = storedReportAbsences(
        this.store,
        { id: tenantId, directoryId },
        { confirmedOnly: true },
      );
      const live = new Map(),
        latest = new Map();
      for (const pub of this.store.all('publication', tenantId)) {
        if (
          pub.deletedAt ||
          pub.obsoleteCopy ||
          !pub.appId ||
          gone.has(pub.appId) ||
          (pub.directoryId && pub.directoryId !== directoryId)
        )
          continue;
        live.set(pub.id, pub);
        if (!pub.updatesOnly || pub.assignmentsRetiredAt) continue;
        const prior = latest.get(pub.recipeId);
        if (
          !prior ||
          pub.createdAt > prior.createdAt ||
          (pub.createdAt === prior.createdAt && compareVersions(pub.version, prior.version) > 0)
        )
          latest.set(pub.recipeId, pub);
      }
      index = { revision, external, directoryId, live, latest };
      this.reachSources.set(tenantId, index);
    }
    const pub = index.live.get(issue.publicationId);
    const current = pub?.appId === issue.appId && pub?.recipeId === issue.recipeId;
    const next = index.latest.get(issue.recipeId);
    // A replacement may carry exactly the same version. The evaluator moves
    // the incident only after the new publication has enough evidence.
    if (
      next &&
      next.id !== issue.publicationId &&
      compareVersions(next.version, issue.version) >= 0 &&
      (!current ||
        issue.evidenceStale ||
        pub.assignmentsRetiredAt ||
        !(issue.lastEvaluatedAt > next.createdAt))
    )
      return 'successor';
    return current ? 'current' : null;
  }
  reachHoldReason(event) {
    if (!event?.reachesNoDevice) return;
    const issue = this.healthIssue(event);
    if (issue?.class !== 'reaches-no-device' || issue.status === 'dismissed') return;
    const source = this.reachSource(event, issue);
    if (!source) return;
    const subscription = this.store.get(
      'subscription',
      `${event.tenantId}:${issue.recipeId}`,
      event.tenantId,
    );
    if (
      issue.status !== 'open' &&
      !(
        issue.resolutionReason === 'updates-paused' &&
        issue.deviceCount > 0 &&
        !(issue.lastEvaluatedAt > issue.resolvedAt)
      )
    )
      return;
    if (automaticUpdatesPaused(subscription))
      return 'Waiting because automatic updates are paused.';
    // The evaluator may not have seen the resume yet. A pause can even start
    // and end between evaluations, while the previous report ages out.
    if (
      source === 'successor' ||
      issue.status === 'resolved' ||
      (subscription?.enabled &&
        subscription.autoPublish &&
        subscription.updatedAt > issue.lastEvaluatedAt &&
        !issue.evidenceStale &&
        updateHealthEvidenceStale(issue, this.now()))
    )
      return 'Waiting for an update health check.';
  }
  isOpenHealthEvent(event, inactiveApps = undefined) {
    if (event.type !== 'update-health.issue') return true;
    if (!event.directoryId || !event.resourceId) return false;
    const issue = this.healthIssue(event);
    if (!issue) return false;
    const inactive =
      inactiveApps ??
      inactiveReportingApps(
        this.store,
        { id: event.tenantId, directoryId: event.directoryId },
        this.now(),
      );
    if (issue.class === 'reaches-no-device')
      return (
        this.reachSource(event, issue) === 'current' &&
        !inactive.has(issue.appId) &&
        hasCurrentFailure(issue, event.directoryId, this.now()) &&
        !automaticUpdatesPaused(
          this.store.get('subscription', `${event.tenantId}:${issue.recipeId}`, event.tenantId),
        )
      );
    // Quiet hours and retries can outlast a report. The app must still be in scope for delivery.
    if (issue.status === 'open' && !inactive.has(issue.appId)) return true;
    // The alert also stands for later versions of the same skip, which send none of their own.
    return (
      issue.class === skippedAppClass &&
      issue.status !== 'dismissed' &&
      this.store
        .all('updateHealthIssue', event.tenantId)
        .some(
          (row) =>
            row.id !== issue.id &&
            row.class === skippedAppClass &&
            row.directoryId === issue.directoryId &&
            row.status === 'open' &&
            !inactive.has(row.appId) &&
            skipConditionId(row) === skipConditionId(issue),
        )
    );
  }
  digestItems(event) {
    return this.store.db
      .prepare(
        `SELECT body FROM records WHERE kind='notificationEvent' AND tenant=?
           AND json_extract(body,'$.directoryId') IS ?
           AND json_extract(body,'$.digestId')=?`,
      )
      .all(event.tenantId, event.directoryId, event.id)
      .map((row) => this.store.decode('notificationEvent', row, event.tenantId));
  }
  deliverableEvent(event, destination, split = false) {
    if (!this.isOpenHealthEvent(event)) return null;
    if (
      event.type !== 'digest' ||
      (!event.counts?.['update-health.issue'] && !destination?.events && !destination?.severities)
    )
      return event;
    const inactiveApps = event.counts?.['update-health.issue']
      ? inactiveReportingApps(
          this.store,
          { id: event.tenantId, directoryId: event.directoryId },
          this.now(),
        )
      : undefined;
    const tenant = this.store.get('tenant', event.tenantId);
    const items = this.digestItems(event).filter((item) => {
      if (!matchesDestination(destination, item, tenant)) return false;
      if (item.reachesNoDevice) {
        // A retry must never put a warning back into a digest after it got its own row.
        if (this.store.get('notificationOutbox', hash([item.id, destination.id]), event.tenantId))
          return false;
        if (this.reachHoldReason(item)) {
          if (split) this.enqueue(item, { destinations: [destination] }, destination.id);
          return false;
        }
      }
      return this.isOpenHealthEvent(item, inactiveApps);
    });
    if (items.length === event.count) return event;
    const counts = {};
    for (const item of items) counts[item.type] = (counts[item.type] || 0) + 1;
    return items.length ? { ...event, count: items.length, counts } : null;
  }
  async deliver(row) {
    const tenant = this.store.get('tenant', row.tenantId);
    if (!tenant || row.directoryId !== this.directory(row.tenantId)) {
      this.store.put('notificationOutbox', {
        ...row,
        status: 'cancelled',
        finalizedAt: new Date(this.now()).toISOString(),
        error: 'Customer directory changed',
      });
      return;
    }
    row = { ...row, uncertainAttempts: uncertainCount(row) };
    const scope = row.destinationScope === hub ? hub : tenant.id;
    const c = this.config(scope);
    const settings = this.hubSettings();
    if (!c.enabled && row.eventType !== 'test') {
      if (row.status === 'sending')
        this.store.put('notificationOutbox', { ...row, status: 'pending', leaseUntil: undefined });
      return;
    }
    const d = c.destinations.find((d) => d.id === row.destinationId && d.enabled),
      event = this.store.get('notificationEvent', row.eventId, tenant.id);
    const stillRouted = (config, destination, currentTenant) =>
      destination?.enabled &&
      matchesCustomerTags(currentTenant, destination.customerTags) &&
      (['test', 'digest', 'customer.report'].includes(event.type) ||
        (config.events.includes(event.type) &&
          matchesDestination(destination, event, currentTenant)));
    if (!d || !event || !isPresentRoute(scope, d, row, settings) || !stillRouted(c, d, tenant)) {
      this.store.put('notificationOutbox', {
        ...row,
        status: 'cancelled',
        finalizedAt: new Date(this.now()).toISOString(),
        error: 'Destination configuration changed',
      });
      return;
    }
    const cancellation = {
      status: 'cancelled',
      leaseUntil: 0,
      error: 'Update health incident is no longer eligible for delivery',
    };
    if (this.reachHoldReason(event)) return;
    const test = row.eventType === 'test';
    const now = this.now();
    const retryUntil = retryDeadline(row, now);
    if (!test && !(event.critical && c.criticalOverride) && notificationQuiet(c, now)) {
      this.store.put('notificationOutbox', {
        ...row,
        status: 'pending',
        nextAttemptAt: notificationNextAllowed(c, now),
      });
      return;
    }
    if ((test ? row.attempts : row.uncertainAttempts) >= this.maxAttempts) {
      this.store.put('notificationOutbox', {
        ...row,
        status: 'failed',
        finalizedAt: new Date(this.now()).toISOString(),
        error: uncertainMessage,
      });
      return;
    }
    const waitingForReportLink = row.waitReason === reportConsoleUrlRequired;
    const deliveryEvent = this.store.transaction(() => {
      const ready = this.deliverableEvent(event, d, true);
      if (!ready) {
        this.store.put('notificationOutbox', {
          ...row,
          ...cancellation,
          ...(event.type === 'digest' &&
          this.digestItems(event).some(
            (item) =>
              item.reachesNoDevice &&
              this.store.get('notificationOutbox', hash([item.id, d.id]), tenant.id),
          )
            ? { error: undefined, detail: 'Warnings queued separately. Nothing else to send.' }
            : {}),
          finalizedAt: new Date(now).toISOString(),
        });
        return null;
      }
      row = this.store.put('notificationOutbox', {
        ...row,
        status: 'sending',
        retryUntil,
        attempts: row.attempts + 1,
        lastTriedAt: this.now(),
        leaseUntil: this.now() + 120000,
        waitReason: undefined,
        deferredReport: undefined,
      });
      return ready;
    });
    if (!deliveryEvent) return;
    // The evaluator may move an open incident to the next version during DNS or sign-in.
    const reachVersion = event.reachesNoDevice ? this.healthIssue(event)?.version : undefined;
    const ownsLease = () => {
      const current = this.store.get('notificationOutbox', row.id, tenant.id);
      return (
        current?.status === 'sending' &&
        current.attempts === row.attempts &&
        current.leaseUntil === row.leaseUntil
      );
    };
    const currentDestination = () => {
      const current = this.config(scope);
      return {
        config: current,
        destination: current.destinations.find(
          (x) =>
            x.id === d.id &&
            destinationRevision(x) === row.destinationRevision &&
            stillRouted(current, x, this.store.get('tenant', tenant.id)),
        ),
      };
    };
    const changedTransport = () => {
      const current = this.hubSettings();
      return (
        (scope === hub &&
          d.type === 'email' &&
          settings.relay?.revision !== current.relay?.revision) ||
        (d.type === 'smtp' && settings.mailServer?.revision !== current.mailServer?.revision) ||
        (d.type === 'webhook' &&
          hash(settings.privateWebhookAllowlist) !== hash(current.privateWebhookAllowlist))
      );
    };
    let submitting = false;
    try {
      let attachments, reportLink;
      const beforeReportWrite = () => {
        if (event.type === 'customer.report' && !this.customerReports?.authorizeDelivery(event))
          fail('Report delivery authorization changed', 409);
        if (
          reportLink &&
          this.customerReports.deliveryLink(tenant.id, event.resourceId).url !== reportLink.url
        )
          throw Object.assign(Error('Report link origin changed'), {
            code: 'NOTIFICATION_AUTHORIZATION_CHANGED',
          });
      };
      const beforeWrite = () => {
        const { config: current, destination } = currentDestination();
        if (
          !ownsLease() ||
          this.now() >= row.leaseUntil ||
          this.directory(tenant.id) !== row.directoryId ||
          event.directoryId !== row.directoryId ||
          (!current.enabled && row.eventType !== 'test') ||
          !destination ||
          changedTransport()
        )
          throw Object.assign(Error('Notification delivery authorization changed'), {
            status: 409,
            code: 'NOTIFICATION_AUTHORIZATION_CHANGED',
          });
        beforeReportWrite();
        const latest = this.deliverableEvent(event, d);
        if (
          !latest ||
          latest.count !== deliveryEvent.count ||
          (event.reachesNoDevice && this.healthIssue(event)?.version !== reachVersion)
        )
          throw Object.assign(Error(cancellation.error), { code: 'NOTIFICATION_EVIDENCE_CHANGED' });
        if (d.type === 'webhook')
          return {
            signingSecret: destination.signingEnabled ? destination.signingSecret : undefined,
            authHeaders: destination.authHeaders,
          };
      };
      if (event.type === 'customer.report' && !this.customerReports?.authorizeDelivery(event))
        throw Object.assign(Error('Report authorization changed'), { status: 409 });
      // Before a report is prepared: a large one would wait for a link that it cannot send.
      if (d.type === 'smtp' && !settings.mailServer)
        throw new MailServerError('No mail server is set up.', true);
      if (event.type === 'customer.report') {
        if (isMail(d) && waitingForReportLink) {
          // This immutable snapshot already exceeded the attachment limit on an earlier attempt.
          reportLink = this.customerReports.deliveryLink(tenant.id, event.resourceId);
        } else if (isMail(d)) {
          const artifact = await this.customerReports.artifact(tenant.id, event.resourceId, 'pdf');
          if (artifact.bytes.length > 2 * 1024 * 1024) {
            reportLink = this.customerReports.deliveryLink(tenant.id, event.resourceId);
          } else {
            attachments = [
              {
                '@odata.type': '#microsoft.graph.fileAttachment',
                name: artifact.filename,
                contentType: 'application/pdf',
                contentBytes: artifact.bytes.toString('base64'),
              },
            ];
          }
        }
        beforeWrite();
      }
      let detail;
      const renderMail = () =>
        renderNotificationEmail(deliveryEvent, {
          ...notificationEmailContext(this.store, tenant, deliveryEvent, c.timezone),
          reportLink,
        });
      if (d.type === 'smtp') {
        const mail = renderMail();
        submitting = true;
        const { refused } = await this.mail(
          settings.mailServer,
          this.key,
          {
            ...mail,
            id: row.id,
            eventId: event.id,
            recipients: d.recipients,
            attachments: [...(attachments || []), ...mail.attachments],
          },
          { beforeWrite },
        );
        if (refused.length)
          detail =
            'Not delivered to ' +
            refused
              .map(({ recipient, reply }) => recipient + (reply ? ` (${reply})` : ''))
              .join(', ');
      } else if (d.type === 'email') {
        const relay = scope === hub ? settings.relay : null;
        if (scope === hub && !relay) fail('Configure the MSP email relay first');
        const mail = renderMail();
        await sendNotificationEmail(
          this.graph,
          relay
            ? {
                id: 'notification-hub-relay',
                directoryId: relay.directoryId,
                clientId: relay.clientId,
                secretEncrypted: relay.secretEncrypted,
                updatedAt: relay.revision,
              }
            : tenant,
          relay?.sender || d.sender,
          d.recipients,
          event.id,
          mail,
          attachments,
          beforeWrite,
          () => {
            submitting = true;
          },
        );
      } else {
        const context =
          d.type === 'webhook' && d.payloadVersion === 2
            ? notificationEmailContext(this.store, tenant, deliveryEvent, c.timezone)
            : undefined;
        const payload = notificationPayload(d.type, deliveryEvent, context);
        submitting = true;
        await this.post(d.url, payload, event.id, {
          beforeWrite,
          now: this.now,
          ...(d.type === 'webhook'
            ? { policy: privateWebhookPolicy(settings.privateWebhookAllowlist) }
            : {}),
        });
      }
      if (ownsLease())
        this.store.put('notificationOutbox', {
          ...row,
          status: 'accepted',
          acceptedAt: new Date(this.now()).toISOString(),
          error: undefined,
          ...(detail ? { detail } : {}),
        });
    } catch (error) {
      if (!ownsLease()) return;
      if (event.type === 'customer.report' && error.code === reportConsoleUrlRequired) {
        this.store.put('notificationOutbox', {
          ...row,
          status: 'pending',
          waitReason: reportConsoleUrlRequired,
          retryUntil: row.attempts === 1 ? undefined : retryUntil,
          attempts: row.attempts - 1,
          leaseUntil: 0,
          nextAttemptAt: this.now() + 3600000,
          error: 'Set the console HTTPS address in Authentication settings to deliver this report',
        });
        return;
      }
      if (error.code === 'NOTIFICATION_EVIDENCE_CHANGED') {
        const retry =
          this.deliverableEvent(event, d) ||
          this.reachHoldReason(event) ||
          (event.type === 'digest' &&
            this.digestItems(event).some(
              (item) => this.reachHoldReason(item) && matchesDestination(d, item, tenant),
            ));
        this.store.put('notificationOutbox', {
          ...row,
          ...(retry
            ? {
                status: 'pending',
                leaseUntil: 0,
                attempts: row.attempts - 1,
                nextAttemptAt: this.now(),
              }
            : { ...cancellation, finalizedAt: new Date(this.now()).toISOString() }),
        });
        return;
      }
      if (event.type === 'customer.report' && error.status === 409) {
        this.store.put('notificationOutbox', {
          ...row,
          status: 'cancelled',
          leaseUntil: 0,
          finalizedAt: new Date(this.now()).toISOString(),
          error:
            'Report delivery authorization changed; collection or report policy no longer permits delivery',
        });
        return;
      }
      if (error.code === 'NOTIFICATION_AUTHORIZATION_CHANGED') {
        const changed =
          this.directory(tenant.id) !== row.directoryId ||
          !currentDestination().destination ||
          changedTransport();
        this.store.put('notificationOutbox', {
          ...row,
          status: changed ? 'cancelled' : 'pending',
          leaseUntil: 0,
          attempts: row.attempts - 1,
          nextAttemptAt: this.now(),
          ...(changed ? { finalizedAt: new Date(this.now()).toISOString() } : {}),
          error: changed ? 'Notification delivery authorization changed' : undefined,
        });
        return;
      }
      const mailError = error instanceof MailServerError ? error : null,
        status = error.status ?? error.httpStatus,
        permanent =
          mailError?.permanent ||
          (Number.isInteger(status) &&
            status >= 400 &&
            status < 500 &&
            ![408, 429].includes(status)),
        refused = mailError
          ? !mailError.uncertain
          : error.beforeSubmission ||
            !submitting ||
            connectionFailed(error) ||
            [408, 429].includes(status) ||
            (status >= 500 && status < 600) ||
            [
              'ENOTFOUND',
              'EAI_AGAIN',
              'ECONNREFUSED',
              'ENETUNREACH',
              'EHOSTUNREACH',
              'UND_ERR_CONNECT_TIMEOUT',
            ].includes(error.cause?.cause?.code ?? error.cause?.code ?? error.code),
        uncertainAttempts = row.uncertainAttempts + Number(!permanent && !refused),
        exhausted = (test ? row.attempts : uncertainAttempts) >= this.maxAttempts,
        now = this.now(),
        timedOut = !test && now >= retryUntil,
        failed = permanent || exhausted || timedOut,
        nextTry = now + Math.min(3600000, 30000 * 2 ** (row.attempts - 1)),
        // The last attempt is at the end of the window.
        nextAttemptAt = timedOut ? nextTry : Math.min(retryUntil, nextTry);
      this.store.put('notificationOutbox', {
        ...row,
        uncertainAttempts,
        status: failed ? 'failed' : 'pending',
        ...(failed ? { finalizedAt: new Date(now).toISOString() } : {}),
        nextAttemptAt,
        error: permanent
          ? mailError?.message || 'Provider rejected the configured destination or permissions'
          : timedOut
            ? expiredMessage
            : exhausted
              ? test
                ? 'Test failed after five attempts. Check the destination.'
                : uncertainMessage
              : mailError?.message || 'Transport unavailable; retry scheduled',
      });
      if (!permanent) return nextAttemptAt;
    }
  }
  pendingDigest(tenantId) {
    return this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='notificationEvent' AND tenant=? AND json_extract(body,'$.directoryId') IS ? AND json_extract(body,'$.digestPending')=1",
      )
      .all(tenantId, this.directory(tenantId))
      .map((r) => this.store.decode('notificationEvent', r, tenantId));
  }
  dueRows(tenant, config, reportLinksReady, destination = null) {
    const hubConfig = this.config(hub);
    const now = this.now();
    // Rank before limiting so every destination gets a turn before any gets a second. The
    // message that waited longest since its last try goes first: one that the service always
    // refuses must not hold up the others.
    const selection = destination
      ? "WHERE json_extract(body,'$.destinationScope') IS ? AND json_extract(body,'$.destinationId')=?"
      : `ORDER BY row_number() OVER (
          PARTITION BY json_extract(body,'$.destinationScope'),json_extract(body,'$.destinationId')
          ORDER BY triedAt, due, id), due, id`;
    const due = this.store.db
      .prepare(
        `WITH dueRows AS (
        SELECT id,body,json_extract(body,'$.nextAttemptAt') AS due,coalesce(json_extract(body,'$.lastTriedAt'),0) AS triedAt
        FROM records WHERE kind='notificationOutbox' AND tenant=?
        AND json_extract(body,'$.directoryId') IS ? AND (
          (json_extract(body,'$.status')='pending'
          AND (json_extract(body,'$.nextAttemptAt')<=? OR
            (json_extract(body,'$.waitReason')=? AND json_extract(body,'$.deferredReport') IS NULL AND
              CASE WHEN json_extract(body,'$.destinationScope')='*' THEN ? ELSE ? END))
          AND (json_extract(body,'$.eventType')='test' OR
            CASE WHEN json_extract(body,'$.destinationScope')='*' THEN ? ELSE ? END))
          OR (json_extract(body,'$.status')='sending' AND json_extract(body,'$.leaseUntil')<=?)
        )) SELECT body FROM dueRows ${selection}`,
      )
      .iterate(
        tenant.id,
        tenant.directoryId || null,
        now,
        reportConsoleUrlRequired,
        Number(!!reportLinksReady && !notificationQuiet(hubConfig, now)),
        Number(!!reportLinksReady && !notificationQuiet(config, now)),
        Number(hubConfig.enabled),
        Number(config.enabled),
        now,
        ...(destination ? [destination.destinationScope ?? null, destination.destinationId] : []),
      );
    const rows = [];
    // A pause can last many ticks. Keep the original row without using a delivery slot.
    for (const record of due) {
      const row = this.store.decode('notificationOutbox', record, tenant.id);
      if (
        row.reachesNoDevice &&
        this.reachHoldReason(this.store.get('notificationEvent', row.eventId, tenant.id))
      )
        continue;
      rows.push(row);
      if (!destination && rows.length === 20) break;
    }
    return rows;
  }
  deferDestination(queues, failed, nextAttemptAt, reportLinksReady) {
    for (const queue of queues) {
      const { tenant } = queue;
      if (failed.destinationScope !== hub && tenant.id !== failed.tenantId) continue;
      queue.rows = queue.rows.filter(
        (row) =>
          row.destinationScope !== failed.destinationScope ||
          row.destinationId !== failed.destinationId,
      );
      this.store.transaction(() => {
        for (const row of this.dueRows(tenant, this.config(tenant.id), reportLinksReady, failed)) {
          if (row.id === failed.id) continue;
          this.store.put('notificationOutbox', {
            ...row,
            status: 'pending',
            uncertainAttempts: uncertainCount(row),
            deferredReport: row.waitReason ? true : undefined,
            leaseUntil: 0,
            nextAttemptAt,
            error: row.error || 'Waiting because another message to this destination failed',
          });
        }
      });
    }
  }
  tickError(tenantId, error) {
    try {
      const state = this.state(tenantId);
      if (state.lastErrorAuditAt !== undefined && this.now() - state.lastErrorAuditAt < 3600000)
        return;
      this.store.put('notificationState', { ...state, lastErrorAuditAt: this.now() });
      this.store.audit('scheduler', tenantId, 'notifications.tick.failed', {
        error:
          'Notification processing failed for this customer. Review its destination configuration.',
      });
    } catch {
      /* Shutdown may close the store. */
    }
  }
  retain(tenant) {
    const state = this.state(tenant.id);
    if (state.retainedAt && this.now() - state.retainedAt < 3600000) return;
    const cutoff = new Date(this.now() - 90 * 86400000).toISOString(),
      age =
        "coalesce(json_extract(body,'$.acceptedAt'),json_extract(body,'$.finalizedAt'),json_extract(body,'$.createdAt'),json_extract(body,'$.occurredAt'),json_extract(body,'$.updatedAt'))",
      scope = 'tenant=?',
      args = [tenant.id];
    this.store.transaction(() => {
      // Previous directories cannot deliver again if the customer reconnects to them later.
      const changed = "tenant=? AND json_extract(body,'$.directoryId') IS NOT ?",
        directoryArgs = [tenant.id, tenant.directoryId || null],
        at = new Date(this.now()).toISOString();
      for (const { body } of this.store.db
        .prepare(
          "SELECT body FROM records WHERE kind='notificationOutbox' AND " +
            changed +
            " AND json_extract(body,'$.status') IN ('pending','sending')",
        )
        .all(...directoryArgs))
        this.store.put('notificationOutbox', {
          ...this.store.decode('notificationOutbox', { body }, tenant.id),
          status: 'cancelled',
          leaseUntil: 0,
          finalizedAt: at,
          error: 'Customer directory changed',
        });
      for (const { body } of this.store.db
        .prepare(
          "SELECT body FROM records WHERE kind='notificationEvent' AND " +
            changed +
            " AND json_extract(body,'$.digestPending')=1",
        )
        .all(...directoryArgs))
        this.store.put('notificationEvent', {
          ...this.store.decode('notificationEvent', { body }, tenant.id),
          digestPending: false,
          cancelledAt: at,
        });
      const liveObservations = new Map();
      let rollouts;
      let activeRisk;
      for (const kind of ['notificationEvent', 'notificationOutbox', 'notificationObservation']) {
        const final =
          kind === 'notificationOutbox'
            ? " AND json_extract(body,'$.status') IN ('accepted','failed','cancelled')"
            : kind === 'notificationEvent'
              ? " AND coalesce(json_extract(body,'$.digestPending'),0)=0 AND NOT EXISTS (SELECT 1 FROM records o WHERE o.kind='notificationOutbox' AND o.tenant=r.tenant AND json_extract(o.body,'$.directoryId') IS json_extract(r.body,'$.directoryId') AND json_extract(o.body,'$.eventId') IN (r.id,json_extract(r.body,'$.digestId')) AND json_extract(o.body,'$.status') IN ('pending','sending'))"
              : '';
        const rows = this.store.db
          .prepare(
            'SELECT id' +
              (kind === 'notificationObservation' ? ',body' : '') +
              ' FROM records r WHERE kind=? AND ' +
              scope +
              ' AND ' +
              age +
              '<? AND id NOT IN (SELECT id FROM records WHERE kind=? AND ' +
              scope +
              ' ORDER BY ' +
              age +
              ' DESC,id DESC LIMIT 200)' +
              final,
          )
          .all(kind, ...args, cutoff, kind, ...args);
        for (const row of rows) {
          if (kind === 'notificationObservation') {
            const observation = this.store.decode('notificationObservation', row, tenant.id),
              directoryId = observation.directoryId || null;
            if (observation.riskFinding && directoryId === this.directory(tenant.id)) {
              activeRisk ??= new Set(
                (this.riskInsight?.notificationFindings(tenant.id) || []).map(
                  (finding) => finding.notificationId,
                ),
              );
              if (activeRisk.has(observation.value)) continue;
            }
            if (observation.value) {
              // Existing records have only hashed IDs. Reconstruct their owners to keep live
              // conditions (including legacy rows), while allowing deleted rollouts to expire.
              if (!liveObservations.has(directoryId)) {
                rollouts ??= this.store.all('rollout', tenant.id);
                liveObservations.set(
                  directoryId,
                  new Set([
                    hash([tenant.id, directoryId, 'connection', tenant.id]),
                    ...rollouts.map((r) => hash([tenant.id, directoryId, 'approval', r.id])),
                    ...this.store
                      .all('updateHealthFix', tenant.id)
                      .filter((fix) => fix.directoryId === directoryId)
                      .flatMap((fix) =>
                        ['update-health-fix-pending', 'update-health-fix-applied'].map((kind) =>
                          hash([tenant.id, directoryId, kind, fix.id]),
                        ),
                      ),
                    ...this.store
                      .all('updateHealthIssue', tenant.id)
                      .filter((issue) => issue.directoryId === directoryId)
                      .map((issue) =>
                        hash([
                          tenant.id,
                          directoryId,
                          'update-health',
                          issue.previousId || issue.id,
                        ]),
                      ),
                  ]),
                );
              }
              if (liveObservations.get(directoryId).has(row.id)) continue;
            }
          }
          this.store.remove(kind, row.id);
        }
      }
      this.store.put('notificationState', { ...this.state(tenant.id), retainedAt: this.now() });
    });
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    this.reachSources.clear();
    try {
      const queues = [];
      const origin = this.store.get('authPolicy', 'console')?.publicUrl;
      const reportLinksReady = !!notificationConsoleUrl(origin, '', 'customer-reports');
      for (const tenant of this.store.all('tenant')) {
        try {
          this.retain(tenant);
          this.observe(tenant);
          this.digest(tenant.id);
          queues.push({
            tenant,
            rows: this.dueRows(tenant, this.config(tenant.id), reportLinksReady),
          });
        } catch (error) {
          this.tickError(tenant.id, error);
        }
      }
      let sent = 0;
      while (queues.some((q) => q.rows.length) && sent < 20)
        for (const turn of queues) {
          if (sent >= 20) break;
          // Customers share the destinations of the hub. There too the message that waited longest
          // since its last try goes first, whoever it belongs to. Until then this customer's
          // messages to other destinations go on.
          const queued = turn.rows.find(
            (row) =>
              row.destinationScope !== hub ||
              !queues.some((other) =>
                other.rows.some(
                  (rival) =>
                    rival.destinationScope === hub &&
                    rival.destinationId === row.destinationId &&
                    (rival.lastTriedAt || 0) < (row.lastTriedAt || 0),
                ),
              ),
          );
          if (!queued) continue;
          turn.rows.splice(turn.rows.indexOf(queued), 1);
          const { tenant } = turn;
          try {
            const row = this.store.get('notificationOutbox', queued.id, tenant.id);
            if (
              !row ||
              row.status !== queued.status ||
              row.attempts !== queued.attempts ||
              row.leaseUntil !== queued.leaseUntil
            )
              continue;
            const nextAttemptAt = await this.deliver(row);
            if (nextAttemptAt) this.deferDestination(queues, row, nextAttemptAt, reportLinksReady);
          } catch (error) {
            this.tickError(tenant.id, error);
          }
          sent++;
        }
    } finally {
      this.busy = false;
    }
  }
}
export function registerNotifications(scoped, { notifications }) {
  const input = (req) => {
    const { expectedDirectoryId, ...body } = req.body || {};
    if (
      expectedDirectoryId !== undefined &&
      expectedDirectoryId !== (req.tenant.directoryId || null)
    )
      fail('Customer directory changed. Reload this customer.', 409);
    return body;
  };
  scoped.get('/notifications', (req, res) => res.json(notifications.view(req.tenant.id)));
  scoped.get('/notifications/preview', (req, res) =>
    res.json(notifications.preview(req.tenant.id, req.query.type || 'test')),
  );
  scoped.get('/notifications/preview/html', (req, res) => {
    const preview = notifications.preview(req.tenant.id, req.query.type || 'test');
    res
      .set({
        'X-Frame-Options': 'SAMEORIGIN',
        'Content-Security-Policy':
          "default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; sandbox allow-same-origin",
        'Cache-Control': 'no-store',
      })
      .type('html')
      .send(preview.html.replace(/ href="[^"]*"/g, ' aria-disabled="true"'));
  });
  scoped.put('/notifications/config', (req, res) => {
    if (req.user.role !== 'admin')
      return res
        .status(403)
        .json({ error: 'Only administrators can configure notification destinations' });
    res.json(notifications.save(req.tenant.id, input(req), req.user.id));
  });
  scoped.post('/notifications/test', (req, res) => {
    if (req.user.role === 'viewer')
      return res.status(403).json({ error: 'Viewers cannot send destination tests' });
    const { destinationId, version } = z
      .object({ destinationId: z.string().max(80), version: z.string().max(200).optional() })
      .strict()
      .parse(input(req));
    res
      .status(202)
      .json(notifications.test(req.tenant.id, destinationId, req.user.id, req.tenant.id, version));
  });
  scoped.post('/notifications/destinations/:id/rotate-signing-secret', (req, res) => {
    if (req.user.role !== 'admin')
      return res.status(403).json({ error: 'Only administrators can rotate signing secrets' });
    const { version } = z
      .object({ version: z.string().max(200).optional() })
      .strict()
      .parse(input(req));
    res.json(notifications.rotateSigningSecret(req.tenant.id, req.params.id, req.user.id, version));
  });
}

export function registerMspNotifications(app, { notifications, mspOnly, adminOnly }) {
  const base = '/api/msp/notifications';
  app.get(base, mspOnly, (_req, res) => res.json(notifications.view(hub)));
  app.put(base + '/config', mspOnly, (req, res) =>
    res.json(notifications.save(hub, req.body || {}, req.user.id)),
  );
  app.get(base + '/settings', mspOnly, (_req, res) => res.json(notifications.safeHubSettings()));
  app.put(base + '/settings', adminOnly, (req, res) =>
    res.json(notifications.saveHubSettings(req.body, req.user.id)),
  );
  app.put(base + '/customers/:id/tags', adminOnly, (req, res) =>
    res.json(notifications.saveCustomerTags(req.params.id, req.body, req.user.id)),
  );
  app.post(base + '/test', mspOnly, (req, res) => {
    const { destinationId, tenantId, expectedDirectoryId, version } = z
      .object({
        destinationId: z.string().max(80),
        version: z.string().max(200).optional(),
        tenantId: z.string().min(1).max(150),
        expectedDirectoryId: z.string().nullable(),
      })
      .strict()
      .parse(req.body);
    if (expectedDirectoryId !== notifications.directory(tenantId))
      fail('Customer directory changed', 409);
    res.status(202).json(notifications.test(hub, destinationId, req.user.id, tenantId, version));
  });
  app.post(base + '/destinations/:id/rotate-signing-secret', mspOnly, (req, res) => {
    const { version } = z
      .object({ version: z.string().max(200).optional() })
      .strict()
      .parse(req.body);
    res.json(notifications.rotateSigningSecret(hub, req.params.id, req.user.id, version));
  });
}

/** The mail server belongs to the installation, so only its administrators see or change it. */
export function registerMailServer(app, { notifications, adminOnly }) {
  const path = '/api/mail-server';
  app.get(path, adminOnly, (_req, res) => res.json(notifications.mailServerView()));
  app.put(path, adminOnly, (req, res) =>
    res.json(notifications.saveMailServer(req.body || {}, req.user.id)),
  );
  app.delete(path, adminOnly, (req, res) =>
    res.json(notifications.removeMailServer(req.body?.version, req.user.id)),
  );
  app.post(path + '/test', adminOnly, async (req, res) =>
    res.json(await notifications.testMailServer(req.body || {}, req.user.id)),
  );
}
