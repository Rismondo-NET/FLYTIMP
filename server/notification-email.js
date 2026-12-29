import { credentialLabels } from './credential-expiry.js';
import { readFileSync } from 'node:fs';
import { validBrandingPng } from './psadt-branding.js';
import {
  failureCatalogue,
  failureGroupTitle,
  failureGroupClassification,
} from './update-failure-classes.js';
import { clipText } from './text-presentation.js';
import { withoutAddressCredentials } from './address-credentials.js';

const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const short = (value) => clipText(value, 200);
export const emailEvents = {
  'connection.recovered': [
    'Customer connection recovered',
    'Connected',
    'A customer connection check succeeded after an earlier failure.',
    'Review the customer connection in the console.',
    'success',
    'notifications',
  ],
  'rollout.recovered': [
    'Rollout resumed',
    'Active',
    'An operator resumed a paused rollout.',
    'Review the next ring and its health gates.',
    'success',
    'rings',
  ],
  'approval.resolved': [
    'Rollout approval resolved',
    'Updated',
    'The previously reported ring is no longer awaiting approval.',
    'Review the current rollout stage.',
    'info',
    'rings',
  ],
  'update-health.resolved': [
    'Update health incident resolved',
    'Resolved',
    'Current reporting resolved the previously detected incident.',
    'Review the update health evidence.',
    'success',
    'update-health',
  ],
  'remediation.recovered': [
    'Update health scripts are available again',
    'Active',
    'The remediation service is active after an earlier block.',
    'Review the latest script evidence.',
    'success',
    'update-health',
  ],
  'drift.detected': [
    'Deployment drift detected',
    'Review required',
    'Collected live configuration differs from managed desired configuration.',
    'Review the drift evidence in the console.',
    'warning',
    'notifications',
  ],
  'drift.resolved': [
    'Deployment drift resolved',
    'In sync',
    'The latest complete snapshot shows the managed configuration is in sync.',
    'Review the collected configuration in the console.',
    'success',
    'notifications',
  ],
  'campaign.target.blocked': [
    'Campaign target needs attention',
    'Review required',
    'A campaign target failed or reached a blocked checkpoint.',
    'Review the target checkpoint in Application sets.',
    'warning',
    'notifications',
  ],
  'campaign.target.recovered': [
    'Campaign target resumed',
    'Updated',
    'The campaign target moved past its failed or blocked state.',
    'Review its current checkpoint in Application sets.',
    'info',
    'notifications',
  ],
  'campaign.target.completed': [
    'Campaign target completed',
    'Completed',
    'The campaign target completed its configured stage.',
    'Review its result in Application sets.',
    'success',
    'notifications',
  ],
  'risk.finding': [
    'Product risk finding',
    'Review required',
    'A configured public feed matched an observed product version to known risk.',
    'Sign in and open Risk insight to review the version, feed evidence and deployment options.',
    'warning',
    'notifications',
  ],
  'content-refresh.pending': [
    'Published content needs review',
    'Review required',
    'Published content predates the current catalogue or generator.',
    'Review the same-version content changes in Update health.',
    'warning',
    'update-health',
  ],
  'content-refresh.applied': [
    'Published content refreshed',
    'Available in Intune',
    'Reviewed same-version content was activated while retaining app IDs and assignments.',
    'Review publication results and device outcomes in Update health.',
    'success',
    'update-health',
  ],
  'content-refresh.failed': [
    'Published content refresh needs attention',
    'Needs attention',
    'A content refresh did not finish for every selected publication.',
    'Review the result of each publication, then continue or cancel the refresh.',
    'danger',
    'update-health',
  ],
  'publication.succeeded': [
    'Publication succeeded',
    'Available in Intune',
    'The application is available in Intune. This does not confirm installation on devices.',
    'Review assignments and device outcomes.',
    'success',
    'builds',
  ],
  'publication.failed': [
    'Publication failed',
    'Needs attention',
    'FLYTIMP could not complete this publication.',
    'Open the job, resolve the cause, then retry publication.',
    'danger',
    'builds',
  ],
  'rollout.paused': [
    'Rollout paused',
    'Paused',
    'Delivery has paused before the remaining rings.',
    'Review the rollout and its evidence before resuming.',
    'warning',
    'rings',
  ],
  'approval.needed': [
    'Approval needed',
    'Review required',
    'The next delivery ring is ready for your review.',
    'Sign in to review the targets and approve the ring. Email does not grant approval.',
    'warning',
    'rings',
  ],
  'version.transition': [
    'Version transition updated',
    'Transition update',
    'A version hand-over has a new outcome.',
    'Review the transition and its assignment evidence.',
    'info',
    'transitions',
  ],
  'connection.failed': [
    'Customer connection failed',
    'Connection unavailable',
    'The customer connection needs attention.',
    'Test the connection and check credentials, administrator consent and connectivity.',
    'danger',
    'customers',
  ],
  'credential.expiring': [
    'Credential renewal needed',
    'Renewal needed',
    'A configured credential is approaching or past its expiry.',
    'Renew the credential and verify the replacement.',
    'warning',
    'settings',
  ],
  'certificate.expiring': [
    'Signing certificate expires soon',
    'Renewal needed',
    'A configured signing certificate is approaching or past its expiry.',
    'Renew the certificate and update signing settings before building new signed packages.',
    'warning',
    'settings',
  ],
  'update-health.issue': [
    'Update failures detected',
    'Review required',
    'Fresh Intune reports show failing updates on reporting devices.',
    'Open Update health to review the classified evidence and next step.',
    'warning',
    'update-health',
  ],
  'update-health.fix-pending': [
    'Fix needs approval',
    'Review required',
    'A reviewed same-version package fix needs an operator decision.',
    'Open Update health to review what changes and what stays. Email does not grant approval.',
    'warning',
    'update-health',
  ],
  'update-health.fix-applied': [
    'Fix applied',
    'Waiting for devices',
    'The existing application’s package content was replaced with a same-version revision.',
    'Open Update health to review later Intune reports. Application of a fix does not confirm device recovery.',
    'success',
    'update-health',
  ],
  'remediation.blocked': [
    'Update health scripts are blocked',
    'Review required',
    'The tenant configuration prevents publishing or verifying the update health scripts.',
    'Open the Settings tab in Update health to review the status and required action.',
    'warning',
    'update-health',
  ],
  test: [
    'Notification test',
    'Test message',
    'This is a test of your saved email destination. No application or device changes were made.',
    'Confirm that the branding, readable details and console link look correct.',
    'info',
    'notifications',
  ],
  digest: [
    'Daily operational digest',
    'Daily summary',
    'Your selected operational events, grouped for this customer.',
    'Review the customer operations that need attention.',
    'info',
    'notifications',
  ],
  'customer.report': [
    'Patch service report',
    'Report ready',
    'Your patch service report is ready. The PDF is attached to this email.',
    'Sign in to the customer portal to review the report.',
    'info',
    'customer-reports',
  ],
};
const fallbackLogo = readFileSync(
  new URL('../public/brand/icon-192.png', import.meta.url),
).toString('base64');
export function notificationConsoleUrl(origin, tenantId, page) {
  try {
    const url = new URL(origin);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      return null;
    url.searchParams.set('customer', tenantId);
    url.searchParams.set('notification', '1');
    url.hash = page;
    return url.href;
  } catch {
    return null;
  }
}
export function safeNotificationFailure(error, code = undefined) {
  const value = String(error || '');
  if (/401|403|unauthori[sz]ed|forbidden|permission|consent/i.test(value))
    return 'The service rejected access. Check the customer credentials and Graph permissions.';
  if (/429|throttl|rate.limit/i.test(value))
    return 'The service limited requests. Review the job before retrying after the limit clears.';
  if (
    ['GRAPH_TIMEOUT', 'GRAPH_NETWORK'].includes(code) ||
    /timeout|timed out|ENOTFOUND|ECONN|network|fetch failed/i.test(value)
  )
    return 'The service could not be reached reliably. Check connectivity and retry the job.';
  if (/signature|checksum|hash mismatch/i.test(value))
    return 'Package integrity or signing validation failed. Inspect the package evidence before retrying.';
  return 'The operation did not complete. The authenticated console contains the diagnostic details.';
}
export function notificationEmailContext(store, tenant, event, timezone = 'UTC') {
  const get = (kind, id) => (id ? store.get(kind, id, tenant.id) : null);
  const job = event.type.startsWith('publication.') ? get('job', event.resourceId) : null;
  const rollout = /^(rollout|approval)\./.test(event.type)
    ? get('rollout', event.resourceId)
    : null;
  const transition =
    event.type === 'version.transition' ? get('versionTransition', event.resourceId) : null;
  const candidate = ['update-health.issue', 'update-health.resolved'].includes(event.type)
    ? get('updateHealthIssue', event.resourceId)
    : null;
  const issue = candidate?.directoryId === tenant.directoryId ? candidate : null;
  const fixCandidate = ['update-health.fix-pending', 'update-health.fix-applied'].includes(
    event.type,
  )
    ? get('updateHealthFix', event.resourceId)
    : null;
  const fix = fixCandidate?.directoryId === tenant.directoryId ? fixCandidate : null;
  const refreshCandidate = event.type.startsWith('content-refresh.')
    ? get(
        event.type === 'content-refresh.pending' ? 'contentRefreshPlan' : 'contentRefreshOperation',
        event.resourceId,
      )
    : null;
  const refresh = refreshCandidate?.directoryId === tenant.directoryId ? refreshCandidate : null;
  const campaign = event.type.startsWith('campaign.')
    ? get('campaignTarget', event.resourceId)
    : null;
  const deployment = event.type.startsWith('drift.')
    ? store.all('publication', tenant.id).find((p) => p.appId === event.resourceId && !p.deletedAt)
    : null;
  const recipeId =
    job?.payload?.recipeId ||
    rollout?.recipeId ||
    transition?.recipeId ||
    issue?.recipeId ||
    fix?.recipeId ||
    refresh?.recipeId ||
    campaign?.recipeId ||
    deployment?.recipeId ||
    (event.type === 'risk.finding' ? event.resourceId : null);
  const recipe =
    get('recipe', recipeId) ||
    get('removedRecipe', recipeId) ||
    (event.type.startsWith('publication.') ? get('recipe', event.resourceId) : null);
  const build = get('build', job?.payload?.buildId);
  const facts = [['Customer', short(tenant.name || 'Customer workspace')]];
  if (recipe) {
    facts.push(['Application', short(recipe.name)]);
    if (recipe.profileName && recipe.profileName !== 'Default')
      facts.push(['Profile', short(recipe.profileName)]);
  }
  const version =
    build?.release?.version ||
    rollout?.version ||
    issue?.version ||
    fix?.plan?.version ||
    refresh?.version ||
    transition?.targetVersion ||
    deployment?.version ||
    event.riskContext?.version;
  if (fix)
    facts.push(
      ['Fix', 'Rebuild and republish'],
      [
        'Approval',
        fix.autoApproved ? 'Automatic' : fix.approvedBy ? 'Operator' : 'Awaiting decision',
      ],
      ['Evidence', 'intune-reported'],
      ['Evidence collected', short(fix.evidenceAt)],
    );
  const failureClass =
    event.reachesNoDevice === true
      ? 'reaches-no-device'
      : event.noSignedInUser === true
        ? 'no-signed-in-user'
        : issue?.class;
  const reachesNoDevice = failureClass === 'reaches-no-device';
  const noSignedInUser = failureClass === 'no-signed-in-user';
  if (issue)
    facts.push(
      [
        failureClass === 'waiting'
          ? 'Waiting status'
          : noSignedInUser || reachesNoDevice
            ? 'Skip reason'
            : 'Failure class',
        short(
          noSignedInUser
            ? failureCatalogue.classes['no-signed-in-user'].title
            : failureGroupTitle(issue),
        ),
      ],
      [
        failureClass === 'waiting'
          ? 'Reporting devices waiting'
          : noSignedInUser || reachesNoDevice
            ? 'Reporting devices skipped'
            : 'Reporting devices failing',
        String(issue.deviceCount),
      ],
      ['Evidence', issue.deviceReported ? 'intune-reported + device-reported' : 'intune-reported'],
    );
  if (issue?.class === 'waiting')
    facts.push(['Longest observed wait', `${issue.waitingDays || 0} days`]);
  if (issue?.class === 'unknown') {
    const explanation = failureGroupClassification(issue)?.explanation;
    if (explanation) facts.push(['Code meaning', short(explanation)]);
  }
  if (issue?.deviceReported)
    facts.push(['Latest device evidence', short(issue.deviceReported.latestAt)]);
  if (version) facts.push(['Version', short(version)]);
  if (transition?.sourceVersion || transition?.targetVersion)
    facts.push([
      'Version change',
      short(transition.sourceVersion || 'Previous') +
        ' → ' +
        short(transition.targetVersion || 'Next'),
    ]);
  if (event.outcome) facts.push(['Outcome', event.outcome === 'failed' ? 'Failed' : 'Completed']);
  const nextRing = rollout?.rings?.find((r) => r.status !== 'assigned');
  if (nextRing?.name) facts.push(['Ring', short(nextRing.name)]);
  if (event.credential) {
    facts.push(['Credential', credentialLabels[event.credential.type]]);
    facts.push(['Validity ends', short(event.credential.notAfter)]);
    facts.push([
      'Status',
      event.credential.band ? `Within ${event.credential.band} days` : 'Expired',
    ]);
  } else if (event.type === 'certificate.expiring') {
    const thumbprint = tenant.settings?.codeSigning?.certificateThumbprint;
    const cert = store
      .all('build', tenant.id)
      .find(
        (b) =>
          b.codeSigning?.certificateThumbprint === thumbprint &&
          b.codeSigning?.certificateExpiresAt,
      )?.codeSigning;
    if (cert) facts.push(['Certificate expires', short(cert.certificateExpiresAt)]);
  }
  let when = 'Time unavailable';
  try {
    when =
      new Intl.DateTimeFormat('en-GB', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: timezone,
      }).format(new Date(event.occurredAt)) +
      ' · ' +
      timezone;
  } catch {}
  facts.push([event.type === 'digest' ? 'Digest prepared' : 'Event time', when]);
  const branding = tenant.settings?.psadtBranding || {},
    logo =
      branding.logoBase64 && validBrandingPng(branding.logoBase64)
        ? branding.logoBase64
        : fallbackLogo;
  const publicUrl = store.get('authPolicy', 'console')?.publicUrl || '';
  const customer = short(tenant.name || 'Customer workspace');
  const selectableCode = (issue?.codes || []).find((code) =>
    /^(?:0x[0-9a-f]{1,8}|-?\d{1,10})$/i.test(String(code)),
  );
  const transportCode = ['GRAPH_TIMEOUT', 'GRAPH_NETWORK'].includes(job?.code) ? job.code : null;
  return {
    customer,
    brand: short(tenant.settings?.companyName || 'FLYTIMP'),
    accent: /^#[a-f0-9]{6}$/i.test(branding.accentColor || '') ? branding.accentColor : '#b8e600',
    logo,
    facts,
    waiting: event.waiting === true || issue?.class === 'waiting',
    updateReach:
      reachesNoDevice && issue
        ? {
            detail: clipText(issue.classification?.explanation, 500),
            remedy: short(issue.profileRemedy),
          }
        : undefined,
    failure:
      event.type === 'publication.failed' || event.outcome === 'failed'
        ? safeNotificationFailure(job?.error, job?.code)
        : null,
    publicUrl,
    webhook: {
      customerName: customer,
      applicationName: recipe?.name ? short(recipe.name) : event.riskContext?.application || null,
      version: version ? short(version) : null,
      deviceCount:
        Number.isSafeInteger(issue?.deviceCount) && issue.deviceCount >= 0
          ? issue.deviceCount
          : (event.riskContext?.deviceCount ?? null),
      failureClass: /^[a-z][a-z0-9-]{0,49}$/.test(failureClass || '') ? failureClass : null,
      errorCode: selectableCode === undefined ? transportCode : String(selectableCode),
      consoleUrl: notificationConsoleUrl(
        publicUrl,
        tenant.id,
        emailEvents[event.type]?.[5] || 'notifications',
      ),
    },
  };
}

export function sendNotificationEmail(
  graph,
  tenant,
  sender,
  recipients,
  eventId,
  mail,
  attachments,
  beforeWrite,
  onDispatch,
) {
  return graph.request(
    tenant,
    `/users/${encodeURIComponent(sender)}/sendMail`,
    'POST',
    {
      message: {
        subject: mail.subject,
        body: { contentType: 'HTML', content: mail.html },
        toRecipients: recipients.map((address) => ({ emailAddress: { address } })),
        internetMessageHeaders: [{ name: 'x-flytimp-event-id', value: eventId }],
        attachments: [...(attachments || []), ...mail.attachments],
      },
      saveToSentItems: true,
    },
    { beforeWrite, onDispatch },
  );
}
// A digest counts every event of a type, so its label must fit them all.
export const digestLabels = {
  'update-health.issue': 'Update health alerts',
  'rollout.recovered': 'Paused rollouts resolved',
};
export function renderNotificationEmail(storedEvent, storedContext) {
  const event = withoutAddressCredentials(storedEvent),
    context = withoutAddressCredentials(storedContext);
  const waiting = context.waiting && event.type === 'update-health.issue';
  const stopped = event.type === 'rollout.paused';
  const noSignedInUser =
    event.type === 'update-health.issue' &&
    (event.noSignedInUser === true || context.webhook?.failureClass === 'no-signed-in-user');
  const reachesNoDevice =
    event.type === 'update-health.issue' &&
    (event.reachesNoDevice === true || context.webhook?.failureClass === 'reaches-no-device');
  const [title, status, description, next, tone, page] = (event.message
    ? [
        stopped ? 'Update stopped' : 'Update decided',
        stopped ? 'Decision needed' : 'Resolved',
        event.message,
        stopped
          ? 'Open Update rings and review the update.'
          : 'Open Update rings to see the stages of this update.',
        stopped ? 'warning' : 'success',
        'rings',
      ]
    : reachesNoDevice
      ? [
          failureCatalogue.classes['reaches-no-device'].title,
          'Review required',
          context.updateReach?.detail || failureCatalogue.classes['reaches-no-device'].meaning,
          context.updateReach?.remedy || 'Open Update health to review the profile setting.',
          'warning',
          'update-health',
        ]
      : noSignedInUser
        ? [
            failureCatalogue.classes['no-signed-in-user'].title,
            'Review required',
            failureCatalogue.classes['no-signed-in-user'].meaning,
            'Open Update health to review the reported devices.',
            'warning',
            'update-health',
          ]
        : waiting
          ? [
              'Updates waiting',
              'Review required',
              'The update is waiting: the application is open, or a protective condition is not met; the package log on the device names the reason. Devices have waited longer than the configured alert threshold. Waiting does not confirm installation success or failure.',
              'Open Update health to review the evidence and running-application setting. Allowing closing requires administrator confirmation.',
              'warning',
              'update-health',
            ]
          : emailEvents[event.type]) || [
    'Operational event',
    'Update',
    'A customer operation has changed.',
    'Review it in the console.',
    'info',
    'notifications',
  ];
  const colors = {
    success: ['#e9f6ed', '#166534'],
    danger: ['#fff0ee', '#a32424'],
    warning: ['#fff7dd', '#7a5100'],
    info: ['#edf3fa', '#254a70'],
  };
  const [background, foreground] = colors[event.outcome === 'failed' ? 'danger' : tone];
  const reportLink = event.type === 'customer.report' ? context.reportLink : null;
  const url = reportLink?.url || notificationConsoleUrl(context.publicUrl, event.tenantId, page),
    subject = `FLYTIMP · ${context.customer} · ${title}`;
  const counts =
    event.type === 'digest'
      ? Object.entries(event.counts || {})
          .filter(([key, value]) => emailEvents[key] && Number.isSafeInteger(value) && value >= 0)
          .map(([key, value]) => [digestLabels[key] || emailEvents[key][0], String(value)])
      : [];
  const facts = [...context.facts, ...counts];
  const rows = facts
    .map(
      ([name, value]) =>
        `<tr><th align="left" scope="row" style="padding:12px 16px;border-bottom:1px solid #e4e9ee;font-size:13px;font-weight:normal;color:#53616e;width:35%;vertical-align:top">${escape(name)}</th><td style="padding:12px 16px;border-bottom:1px solid #e4e9ee;font-size:14px;overflow-wrap:anywhere">${escape(value)}</td></tr>`,
    )
    .join('');
  const intro = reportLink
    ? 'Your patch service report is ready. Open the report in FLYTIMP and sign in to download the PDF.'
    : event.type === 'digest'
      ? `${Number(event.count) || 0} events in this digest. ${description}`
      : description;
  const reportExpiry = reportLink ? `The report expires ${reportLink.expiresAt}.` : '';
  const text = [
    context.brand,
    title,
    status,
    intro,
    ...facts.map(([k, v]) => `${k}: ${v}`),
    context.failure || '',
    next,
    url
      ? `Open in FLYTIMP: ${url}`
      : 'Open your usual FLYTIMP address. Ask an administrator to save the console HTTPS address to enable email links.',
    reportExpiry,
    `Event reference: ${short(event.id)}`,
    event.resourceId ? `Resource reference: ${short(event.resourceId)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const image = Buffer.from(context.logo, 'base64'),
    width = image.readUInt32BE(16),
    height = image.readUInt32BE(20),
    scale = Math.min(160 / width, 48 / height, 1);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escape(title)}</title></head><body style="margin:0;padding:0;background:#edf1f4;color:#182531;font-family:Arial,Helvetica,sans-serif"><div style="display:none;max-height:0;overflow:hidden">${escape(context.customer + ' · ' + title + ' — ' + intro)}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#fff;border:1px solid #dde4eb;border-radius:12px"><tr><td style="height:6px;background:${context.accent}"></td></tr><tr><td style="padding:28px 28px 20px"><img src="cid:flytimp-brand" width="${Math.max(1, Math.round(width * scale))}" height="${Math.max(1, Math.round(height * scale))}" alt="${escape(context.brand)}" style="display:inline-block;object-fit:contain;vertical-align:middle;border:0"><span style="font-weight:bold;font-size:18px;padding-left:12px">${escape(context.brand)}</span><p style="margin:26px 0 12px;font-size:12px;font-weight:bold;letter-spacing:1px;color:#667583">CUSTOMER OPERATIONS</p><span style="display:inline-block;padding:6px 10px;background:${background};color:${foreground};font-size:12px;font-weight:bold;border-radius:4px">${escape(event.outcome === 'failed' ? 'Failed' : status)}</span><h1 style="font-size:28px;line-height:1.2;margin:16px 0">${escape(title)}</h1><p style="font-size:15px;line-height:1.6;margin:0">${escape(intro)}</p></td></tr><tr><td style="padding:0 28px"><table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e4e9ee;border-collapse:collapse">${rows}</table></td></tr><tr><td style="padding:24px 28px">${context.failure ? `<p style="padding:14px;background:#fff0ee;color:#7d2727;font-size:14px;line-height:1.5">${escape(context.failure)}</p>` : ''}<h2 style="font-size:16px;margin:0 0 8px">Next step</h2><p style="font-size:14px;line-height:1.6;margin:0 0 20px">${escape(next)}</p>${reportExpiry ? `<p style="font-size:14px;line-height:1.5">${escape(reportExpiry)}</p>` : ''}${url ? `<table role="presentation" cellpadding="0" cellspacing="0"><tr><td bgcolor="#172733" style="border-radius:6px"><a href="${escape(url)}" style="display:inline-block;padding:14px 22px;color:#fff;font-size:14px;font-weight:bold;text-decoration:none">Open in FLYTIMP</a></td></tr></table><p style="font-size:12px;line-height:1.5;color:#667583">Sign in with your usual account. Customer access and approvals are checked in the console.</p>` : '<p style="font-size:13px;color:#667583">Open your usual FLYTIMP address. An administrator can enable email links by saving the console HTTPS address.</p>'}</td></tr><tr><td style="padding:18px 28px;background:#f7f9fb;font-size:11px;line-height:1.6;color:#697785;overflow-wrap:anywhere">Sent by FLYTIMP for ${escape(context.customer)}.<br>Event reference: ${escape(short(event.id))}${event.resourceId ? '<br>Resource reference: ' + escape(short(event.resourceId)) : ''}</td></tr></table></td></tr></table></body></html>`;
  return {
    subject: short(subject),
    html,
    text,
    attachments: [
      {
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: 'customer-logo.png',
        contentType: 'image/png',
        contentId: 'flytimp-brand',
        isInline: true,
        contentBytes: context.logo,
      },
    ],
  };
}
