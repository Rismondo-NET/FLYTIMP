# FLYTIMP · Operational notifications

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Start with the [Update self-repair operator guide](UPDATE-SELF-REPAIR.md) for settings, rollout and security review.

Open **Automation → Notifications** in the selected customer workspace. Notifications remain off until an administrator turns them on, and they can be turned on once a destination in use can send. Only administrators can change settings; scoped operators can test a saved enabled destination. Operators and viewers read the events, the times, every recipient, the email preview and the history. Tests are limited to one per customer per 30 seconds.

## Set up notifications

1. Select **Add destination** and choose **Email**, **Teams**, **Slack** or **Webhook**.
2. For email, enter the recipients. If no mail server exists yet, an administrator of the installation can select **Set up mail server** in the same dialog and returns to it with everything still entered.
3. Save, then send the offered test message. The result appears in the row of the destination. For a signed webhook the signing secret is shown first; use **Send test** in the row afterwards.
4. Select **Turn on**.

Each destination shows its state. It follows the messages sent to it as it is set up now: after a change of its recipients, its address or the mail server it reads **Not used yet** again, and the delivery history keeps the earlier results.

| State | Meaning |
| --- | --- |
| Not used yet | Nothing was sent to it so far |
| Works | The service took the last message |
| Works in part | The mail server took the message but refused some recipients. They are named |
| Trying again | Delivery will retry automatically. See the reason and next attempt in Delivery history. [Retry limits](#delivery-attempts) apply |
| Last delivery failed | The last message was given up. The reason is shown |
| No mail server / Not set up | The way to send email is missing. Administrators find **Set up mail server** in the row |
| Off | The destination gets no messages |

**Turn off**, **Remove** and, for a signed webhook, **Rotate signing secret** are in the menu of the row. Turning off or removing the last destination in use also turns notifications off.

**What is sent** groups the events and says when each one is critical: always, only when it fails, when it has expired, or when the risk is critical. The delivery uses the same rule. **When** chooses between sending at once and one message a day, quiet hours, whether critical messages are sent at once anyway, and the time zone. Both are saved together with **Save changes**. Changes that are not saved yet are kept while you use other pages in the same session. Saving settings never sends a message.

Several administrators can work at the same time. A save changes only the settings and destinations you changed and keeps what others saved meanwhile. If someone else changed the same setting or the same destination, nothing is saved and the message names it. If the settings change at the very moment you save, you are asked to try again. This includes replacing an address with another on the same host. For settings last saved before the upgrade, a server restart changes the destination revisions and you may need to reload once. An unrelated save does not cancel waiting messages; a change of the destination itself does.

The customer time zone dropdown shows the city, IANA identifier and current UTC offset. Search by city, region, time zone name or UTC offset; suggested choices include the saved zone, your browser's zone, UTC and common locations. Use the arrow keys and Enter to select, or Escape to close without changing the selection. Previously saved aliases remain selectable. Offsets reflect today's daylight-saving rules; digests and quiet hours follow the selected zone automatically.

## Email appearance and content

Emails use the customer's saved company name, light PNG logo and accent from **Settings → Package defaults → Branding**. If no valid customer logo is configured, they use the FLYTIMP logo. Branding changes apply to the next email and future package builds; existing packages remain unchanged.

The layout includes an event heading, status, readable customer/application/profile details when the referenced records remain available, event time in the configured zone, a next step, and support references in the footer. Logos are inline attachments; opening a message does not fetch a remote tracking image. The HTML uses table layout, system fonts and inline styles for email clients.

| Event | What the message explains |
| --- | --- |
| Publication succeeded | The app is available in Intune; device installation is a separate outcome |
| Publication failed | A safe failure category and a prompt to inspect the job |
| Rollout paused | Delivery is paused; review before resuming. For an [update that stopped because of its device results](HEALTH-GATES.md#default-stages-and-the-check-between-them) the message names the customer, application, version, number of failed devices and most common reason, as Overview shows them. Update health alerts are sent as usual |
| Approval needed | The next ring needs review; approve only inside the authenticated console |
| Version transition | The hand-over outcome and available version/profile details |
| Customer connection failed | Review connectivity, credentials and administrator consent |
| Certificate expiring | Renew signing credentials before building new signed packages |
| Update failures detected | A new Update health failure fingerprint or a waiting incident above the customer’s alert-after threshold; digests label these “Update health alerts”. Review Intune evidence in Update health |
| Fix needs approval | A same-version package fix needs an operator decision in Update health |
| Fix applied | Content replacement finished; later Intune reports measure device recovery |
| Update health scripts are blocked | A directory-bound Remediations state entered blocked; review Update health Settings |
| Product risk finding | A configured public feed matched an observed product version. Findings that automatic updates are already resolving are left out until they become an [alert](RISK-INSIGHT.md#when-a-finding-becomes-an-alert). Review the evidence and options in Risk insight |
| Daily digest | Counts by subscribed event for this customer |
| Destination test | A clearly identified test with no application/device changes |
| Patch service report | A report-ready message with the existing PDF attachment |

Raw worker errors, logs, credentials and tokens are not included. Failure explanations use fixed categories such as access, connectivity, rate limiting and integrity; detailed diagnostics remain in the authenticated console. Deleted or unavailable resources retain their support reference without inventing an application name. Resource names are resolved only within the event's customer.

## Preview and test

**Preview email** shows every email type with saved customer branding and illustrative event content. It sends nothing and creates no delivery record. Preview links are disabled. **Send test** sends a real message to a saved, enabled destination; it works even when operational notifications are off and bypasses quiet hours. Viewer accounts cannot send tests.

Actual **Open in FLYTIMP** links use the saved console HTTPS address from **Settings → Access & account**. Fresh guided installations set this address from the chosen hostname. Existing installations without an address show instructions instead of an invented link. The selected customer and page survive sign-in in the same browser tab for up to 30 minutes. Access is checked after login; links grant no permissions or approval. Customer portal accounts remain restricted to their assigned customer reports.

## Your own mail server

One mail server (SMTP) sends email for all customers and the notification hub. Administrators of the installation set it up under **Mail server** on the Notifications page or in **Customers → Notification hub**. Customers' administrators see its sender address only.

| Setting | Meaning |
| --- | --- |
| Server, port | Name or address. A server in your own network is allowed. Loopback, link-local and unspecified addresses are refused, also when a name resolves to them |
| Security | **STARTTLS** (587) starts encryption before anything is sent, and stops if the server does not offer it. **TLS** (465) is encrypted from the start. **None** (25) sends without encryption and without a sign-in |
| User name, password | Only with encryption. The password is encrypted with the application master key and is never shown again. A change of server, port, security or user name needs the password again |
| Sender address, sender name | Used for every message sent through this server |

**Send test** in the dialog sends one real message with the values as entered and answers in one sentence, before you save.

The certificate of the server is always checked, against the public certificate authorities and those trusted by the operating system of the console. For a server with an internal certificate, add the issuing authority there. This check cannot be turned off.

A temporary refusal (4xx), a timeout or a failed connection is tried again on the schedule below. A permanent refusal (5xx) of the sign-in, sender, message or all recipients is final. An untrusted certificate or missing STARTTLS also stops delivery. When the server takes a message for some recipients only, the message counts as accepted, the refused recipients are named, and nothing is sent twice. Every attempt for one event and destination carries the same `Message-ID` and `X-FLYTIMP-Event-Id`. Messages have an HTML and a text part.

Saving or removing the mail server cancels messages that still wait for it, so that nothing goes out through a server you replaced. Destinations stay as they are. Without a mail server they show **No mail server** and send nothing until one is set up. Notifications that are on stay on; they cannot be turned on while no destination can send. If someone else changed the mail server while your dialog was open, nothing is saved or removed and your entries stay in the dialog.

| Route (installation administrators) | Request and response |
| --- | --- |
| `GET /api/mail-server` | Returns `configured`, `passwordSet`, `host`, `port`, `security`, `username`, `senderAddress`, `senderName`, the `version` of these settings and the destinations that use them. Never the password |
| `PUT /api/mail-server` | Saves the settings. `version` is required and comes from `GET`; if the settings changed since, the answer is 409. Omit `password` to keep the saved one for the same server, port, security and user name |
| `DELETE /api/mail-server` | Removes the settings. Needs `version` in the body, as above |
| `POST /api/mail-server/test` | Sends one message to `recipient` with the given settings. One test at a time |

Destinations that use the mail server have the type `smtp` and `recipients`. A destination of this type needs no permission in Microsoft Graph.

## Email through Microsoft 365

Select **Microsoft 365** under **Send with**, an Exchange Online sender mailbox and recipients. The customer's Graph application needs **Mail.Send application permission** and administrator consent; apply your organization's mailbox access restrictions. No additional permission is introduced by the new layout. See Microsoft's [sendMail API](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0) and [inline file attachment fields](https://learn.microsoft.com/en-us/graph/api/resources/fileattachment?view=graph-rest-1.0).

The subject includes FLYTIMP, the readable customer name and event. Sent items are retained. HTML is sent through the existing Graph transport with an inline PNG; report emails retain their PDF. The preview also exposes a text rendering internally, but the Graph request sends an HTML body, not a custom multipart MIME message. The [mail server](#your-own-mail-server) sends both.

Delivery history records acceptance by the provider. An uncertain response can produce duplicates. Teams and Slack keep their provider-specific payloads, and generic webhooks default to version 1.

Check that the message reaches the Exchange Online mailbox and renders correctly in the Outlook or Gmail clients your recipients use.

## Other transports and delivery policies

Open **Customers → Notification hub** to configure shared destinations, customer-tag routing, event subscriptions and severity filters. Administrators manage the mail server, notification tags, the central M365 relay and the private-host allowlist. Tags, events, severities and webhook options of a destination are under **More options**. For a generic webhook, choose **Version 2** to receive structured event details. Copy the signing secret immediately after enabling signing or rotating it. Saved webhook URLs and custom authentication header values are write-only.

**Generic webhook:** configure a public HTTPS URL on port 443. The JSON body includes `schemaVersion`, `eventId`, `customerId`, `type`, `occurredAt`, and a fixed operational message. Digests include event counts. The `X-PackageFactory-Event-Id` header is stable across retries; receivers should deduplicate on it. URLs can carry a provider's secret query or path token; the complete destination configuration is encrypted with the existing application master key. The UI returns only the hostname, never the saved URL.

**Teams:** create a Workflow using **When a Teams webhook request is received**, with a trigger authentication setting suitable for your configured secret URL, and a step that posts the supplied Adaptive Card to the intended channel or chat. The adapter sends a `message` containing an `application/vnd.microsoft.card.adaptive` attachment. It does not use retired Office 365 connectors. Assign appropriate workflow co-owners: workflows belong to owners and can become orphaned. Entra-authenticated Workflow triggers needing a separate bearer token are not supported by this adapter. [Microsoft Teams webhook and Workflow documentation](https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook).

**Slack:** enable an incoming webhook in the intended Slack app/workspace/channel and save that URL. The adapter uses a plain-text Block Kit section and disables URL/media unfurling; it does not accept a caller-supplied channel override. [Slack incoming webhook documentation](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/).

Webhook destinations use HTTPS on port 443 with normal certificate and hostname verification. Embedded URL credentials, fragments, redirects and private or reserved addresses are refused by default. Each attempt validates every DNS answer and pins one authorized address for the TLS connection. Teams and Slack require public addresses. An administrator can allow generic webhooks to resolve to exact addresses or CIDRs, or add an exact DNS name for a LAN address in private IPv4, shared-address space or IPv6 unique-local ranges. The allowlist rejects loopback, link-local and unspecified addresses, including CIDRs that cover them. DNS answers in these ranges are refused. Resolution and requests each have a 15-second limit. The body limit is 28 KB. History contains fixed transport statuses.

### Webhook version 2 and signatures

Set `payloadVersion: 2` on a generic webhook to receive the [version 2 JSON Schema](notification-webhook-v2.schema.json). It adds customer and application names, version, severity, device count, failure class, an error code, the authenticated console URL, resource ID, and correlation ID to the version 1 envelope. Unavailable fields are `null`. The device count is aggregate evidence. Severity is `info`, `warning`, or `critical`. Use `eventId` to deduplicate retries and `correlationId` to associate a reported incident with its resolution when supplied.

On a signed webhook, `X-FLYTIMP-Timestamp` carries Unix time in whole seconds and `X-FLYTIMP-Signature` carries `sha256=<lowercase hex>`. Compute HMAC-SHA256 with the UTF-8 signing secret over the timestamp string, one period, and the exact transmitted UTF-8 request body bytes. Verify with a constant-time comparison, enforce a timestamp window, and deduplicate `X-PackageFactory-Event-Id` separately. Each attempt signs its own timestamp. The console generates the signing secret and returns it once at creation or rotation. Queued sends and sends still resolving DNS pick up current credentials immediately before submission. Rotating a signing secret or auth header preserves those sends. Changing the destination URL cancels its old queued sends, generates a new signing secret if signing is enabled, and clears retained auth headers. An explicit header array may be provided for the new URL.

### MSP notification hub API

MSP operators have all-customer operator access. They and administrators can configure hub destinations under `/api/msp/notifications`. The hub stores its configuration under `tenantId: "*"`. A customer can deliver the same event to its own configured destinations and one or more independently configured hub destinations. Each hub destination receives one outbox entry even when several tags match. Hub destinations handle individual events and support quiet hours. Customer reports continue to use the customer’s explicit report delivery policy.

| Route | Request and response |
| --- | --- |
| `GET /api/msp/notifications` | Returns `tenantId`, `config`, `directoryId`, `eventTypes`, `severities`, `timezones`, `history`, `pendingDigest`, and `semantics`. Hub history includes customer IDs. |
| `PUT /api/msp/notifications/config` | Accepts the customer configuration shape including `enabled`, `events`, `timezone`, `digest`, `quietHours`, `criticalOverride`, and `destinations`. Keep `digest.enabled` false for the hub. An optional `version` from the view makes the save answer 409 if the settings changed since; without it the settings are replaced. The customer route `PUT /api/tenants/:tenantId/notifications/config` does the same. Each destination in the view has an opaque `revision`. Send it back when editing that destination. A stale revision returns 409. Returns the view and optional one-time `signingSecrets` keyed by destination ID. |
| `GET /api/msp/notifications/settings` | Returns `{privateWebhookAllowlist, relay, customers}`. Customer entries contain `{id, name, directoryId, tags}`. Relay metadata contains `{type, directoryId, clientId, sender, configured}`. |
| `PUT /api/msp/notifications/settings` | Administrator only. Patch `{privateWebhookAllowlist?, relay?}`. Set `relay: null` to clear it. Configure `{type: "m365", directoryId, clientId, sender, clientSecret?}`. Omit the secret to keep it for the same application and directory. Returns settings metadata. |
| `PUT /api/msp/notifications/customers/:id/tags` | Administrator only. Accepts `{expectedDirectoryId, tags}` and returns `{id, directoryId, tags}`. Use `null` for the local packaging workspace’s directory. Tags are normalized to lowercase and apply to notification routing. |
| `POST /api/msp/notifications/test` | Accepts `{destinationId, tenantId, expectedDirectoryId, version?}`. Requires a customer matching the selected destination’s tags. With the `version` from the view it answers 409 if the settings changed since, so that no test follows settings the caller has not seen; the customer route does the same. Returns the updated view with HTTP 202. |
| `POST /api/msp/notifications/destinations/:id/rotate-signing-secret` | Accepts `{version?}` and returns `{signingSecret, version, revision}`. A stale version returns 409. The console reads the settings again and retries rotation once if the destination is unchanged. If the answer is lost, the secret may have changed. Rotate again to get a valid secret. The customer equivalent is `/api/tenants/:tenantId/notifications/destinations/:id/rotate-signing-secret` and requires an administrator. It accepts the optional `expectedDirectoryId` used by other customer writes. |

Destinations accept an optional `events` or `severities` array. An empty array matches nothing and `null` clears that filter. Both filters must match when set. Hub destinations additionally accept `customerTags`. An empty tag array allows all customers and a nonempty array requires any one match. The send rechecks current tags and directory. Generic webhook writes accept `payloadVersion`, `signingEnabled` and `authHeaders: [{name, value}]`. Omit headers to retain them with the same URL, or send `[]` to clear them. Reads return the hostname and `authHeaderNames`. Auth headers accept `Authorization` and custom `X-` names, excluding reserved transport and forwarding names. Header values, URLs, signing secrets and relay credentials use the application master key at rest.

Configure an Exchange Online mailbox and a dedicated single-tenant Microsoft Entra application with scoped `Mail.Send` permission and consent for the central relay. Hub destinations of the type `email` supply `recipients` and share the configured `sender`; the type `smtp` uses the [mail server](#your-own-mail-server). The event retains its original customer’s branding, details and link. Customer email destinations continue using their customer’s Graph connection.

Email, webhook, Teams and Slack share a synchronous check of the current sending lease/status, directory, operational enablement and destination revision immediately before submission. For the mail server, the check follows the sign-in and includes its revision. HTTPS transports check again after DNS resolution. Configured destination tests retain their exception when operational notifications are off; report delivery also requires its report-specific authorisation. A revoked send cannot overwrite a replacement lease or a cancelled record. Messages suspended before submission remain pending without consuming a provider attempt.

### Events and timing

Subscriptions cover publication success/failure, rollout pause, approval needed, completed/failed version transitions (including planning failures), customer connection failure, code-signing certificate expiry and credential renewal. Publication and transition events consume the persisted audit sequence in bounded batches, without its 150-row UI limit. Audit ingestion begins at the current sequence when notifications are first enabled or re-enabled, so old audit history is not broadcast. Existing actionable approval and signer-expiry state can produce a first notification.

Approval events refer to the next unassigned ring only, after its configured delay, when `requireApproval` is true and approval is still absent. If the results of the stage before it are [checked](HEALTH-GATES.md#default-stages-and-the-check-between-them), the event follows once that check has passed. Messages direct the operator to sign in to the console and select the customer. Receiving or viewing a message never approves anything. Discovery of a newer upstream catalogue version is not described as a completed version transition.

Connection alerts detect the customer's persisted `connectionStatus=error`; failures that do not update that status retain their own publication/transition reporting.

Select lifecycle, drift and campaign events explicitly in the notification policy. `connection.recovered` requires a successful connection check after an error. `rollout.recovered` reports a resume action, or that a stopped update was decided or cancelled. `approval.resolved` reports that the observed ring no longer awaits approval. `update-health.resolved` requires a resolved issue record, and `remediation.recovered` requires the directory-bound script state to return to active. `drift.detected` requires a managed difference in the latest stored snapshot, and `drift.resolved` requires complete in-sync evidence. Unavailable observations leave the prior drift incident open. `campaign.target.blocked`, `campaign.target.recovered`, and `campaign.target.completed` follow persisted target states. Risk notifications use the finding’s recorded severity. A temporary absence from a risk feed is insufficient evidence to close a finding.

Attention reports expiry within 30, 14 and 7 days and when validity ends. The **Signing certificate expires soon** event follows the active code-signing thumbprint, using Windows certificate metadata or matching signed-build evidence. Timestamped signatures can remain valid after the signing certificate expires.

The **Credential renewal needed** event covers the selected Entra client certificate, an Entra client secret with an operator-supplied expiry, the Console HTTPS certificate and the active SAML identity-provider and service-provider certificates. Entra and code-signing alerts use the customer's destinations. Console HTTPS and SAML alerts appear to administrators and use the local workspace's notification policy. The service reports the current threshold once per credential and expiry date.

Choose an IANA customer zone such as `Europe/Berlin`. A daily digest collects event counts and becomes eligible at the selected local time. A missing spring clock time is handled at the first later observed local time. The repeated autumn hour emits one digest per local date. Following downtime, a digest becomes eligible when the worker next observes a local time at or after the configured time; it does not fabricate missed daily reports. Quiet hours also use local time and can cross midnight. When you turn quiet hours on, choose different start and end times. While quiet hours are off, the saved times may be the same. A message deferred by quiet hours becomes eligible at the next allowed minute, including daylight-saving changes.

With critical override enabled, publication failures, rollout pauses, connection failures, failed transitions and signing expiry bypass both digest aggregation and quiet hours. Otherwise they follow the same schedule as other events. Disabling operational notifications suspends pending deliveries. Re-enabling cancels older operational alerts. Changing a destination cancels its queued records, rather than redirecting an earlier event to new recipients. Messages already submitted to a provider cannot be recalled. Changing a customer's directory disables its old configuration and prevents old event/history/digest data from being delivered using the new directory's identity.

Update-health alerts observe open, directory-bound issues by issue id and fingerprint (class, version and codes). Changing device counts alone sends no new alert. An application that a new version skips on the same devices, because no work account is signed in, sends no further alert. Existing saved event selections are preserved; new configurations include `update-health.issue`, `update-health.fix-pending` and `update-health.fix-applied`. Waiting alerts above the customer’s alert-after threshold use the same **Update failures detected** subscription, once per incident. Digests label the combined category **Update health alerts**. These events follow normal digest and quiet-hour settings. No device repair or application publication is triggered by a notification.

Pausing automatic updates keeps a queued **Update reaches no device** warning on hold. Before digest assembly the warning stays pending. If a digest is already queued, each destination still waiting gets the other items on time. The warning becomes a separate message for that destination, subject to quiet hours. An empty digest sends nothing. After updates resume, the warning goes out only if the same incident still applies. When a replacement takes over, the warning waits for Update health to check it, even if the old app stays or the replacement has the same version. Dismissal, removal of the profile or last eligible publication, or an evaluation confirming recovery cancels it. An uncertain earlier digest submission can result in a repeat.

A failure recurring after resolution has a new incident identity. It can notify even if observation missed the resolved interval, while counts and unchanged observations remain de-duplicated. Older open issues acquire compatible identities without rebroadcasting their existing alert.

Fix notifications observe directory-bound records rather than inferring progress from audit actions. `update-health.fix-pending` reports a proposed fix that still matches an open issue; `update-health.fix-applied` reports a successfully applied fix. Repeated observations and device-count changes send no duplicate event. Emails show the application, same version, approval source, and `intune-reported` evidence collection time, with an authenticated link to Update health. Webhook payloads add only `fixId` and `evidenceLabel`; plans, raw errors and device identifiers stay in the console. An applied message means content replacement completed, not that devices recovered. Saved event selections are preserved when the new event types become available.

Health observation indexes issues once per customer, including earlier issue-ID aliases, and resolves proposed fixes from that index. Settled fixes do not trigger issue scans. Unchanged health revisions skip observation; proposal expiry still clears pending state. Durable observation sequences and fix history needed for de-duplication are retained.

`remediation.blocked` observes entry into the blocked state and sends once until the service returns to active. It uses the fixed title “Update health scripts are blocked”. Graph errors and scripts remain in the console. Existing event selections are preserved and new customer configurations include this event. Normal digest and quiet hours apply. Missing consent uses the existing permission attention item. [Remediations](REMEDIATIONS.md)

### Reliability and operations

The SQLite `notificationEvent` and `notificationOutbox` records are created in a transaction. Each event/destination pair has one stable outbox identity. A sending lease lasts two minutes. Transient errors and provider rejection are shown as fixed redacted messages; secrets, errors from source jobs, scripts, installer payloads, Graph tokens and uploaded content are excluded from outgoing messages.

#### Delivery attempts

**Attempts** counts all delivery tries. A temporary connection, lookup, greeting or sign-in failure, SMTP 4xx or HTTP 408, 429 or 5xx (including Graph) triggers another try after 30 seconds. The delay doubles up to one hour. The scheduler checks due messages on each tick. After one temporary failure it defers other due messages for that destination to the same retry time without counting an attempt. The message whose last try is longest ago goes first, a new one before all others, so new messages always pass one that the service keeps refusing. A message that already waits for a retry can lose up to an hour for each refused message that was tried longer ago. Other destinations can still send. A tick tries up to 20 messages.

- Ordinary messages are tried for 24 hours from their first attempt. Waiting before it, for example for quiet hours, a report link or a stopped console, does not count. Later waits do. After the 24 hours there is one last attempt.
- A lost answer after submission or a restart during sending may mean the service already took the message. After a restart, delivery waits for the lease to expire. Five uncertain outcomes stop delivery, counted separately from definite refusals. For older records without this count, previous attempts count as uncertain.
- Tests stop after five total attempts. Permanent HTTP 4xx refusals other than 408 and 429 stop delivery immediately. See [mail server refusals](#your-own-mail-server) for SMTP.

Delivery is **at least once**, not exactly once. The provider may accept a request whose response is lost, and Microsoft Graph or provider throttling can retry internally. The custom event ID is a deduplication aid, not a provider guarantee. **Accepted** in history records provider acceptance, not recipient delivery. After the retry limit, correct the transport and use a configured destination test; failed history is preserved. No automatic replay button changes already exhausted events.

The UI displays the latest 200 delivery records. Cleanup can remove older finalized records after 90 days. It keeps waiting messages and their events. Back up the database together with `data/private/master.key`; encrypted destinations require the same key on restoration. Run one scheduler instance. Deployment must wait until active notification sends finish, just as for other outbound operations.

## Verify delivery

Configure the transport for the customer, then choose **Send test** for the destination. Confirm receipt with the recipient. A successful provider response alone cannot confirm delivery.

## Risk notification event

Routes are relative to `/api/tenants/:tenantId` unless written with `/api`. Customer routes require access to the selected workspace. Writes also require a console operator or administrator and a valid CSRF token.

- `risk.finding` can be selected in the notification configuration. Each customer directory gets one event per current product/version and set of matches. Webhook v2 can include the observed version, severity and aggregate device count. Feed descriptions remain in the console. Email sign-in navigation restores the customer from the Notifications page and the message points operators to Risk Insight.
