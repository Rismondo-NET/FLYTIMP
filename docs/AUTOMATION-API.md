# FLYTIMP · Automation API and versioned configuration

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Administrators create credentials under **Automation → API access & reviews**. Choose what the credential is for or tick single actions, then select the customers, the expiry and a request limit. Nothing is allowed by default. A credential expires within 366 days or never: the API takes `expiresAt` as a date or as `null` for no expiry, and refuses a request without it. The bearer value is shown once; store it as the CI secret `FACTORY_AUTOMATION_TOKEN`. The console stores a SHA-256 digest of a random 256-bit secret, never the usable bearer value. Creating a replacement and revoking the old credential provides rotation. The list shows when each credential was last used. Revoked and expired credentials stay listed until an administrator deletes them (`DELETE /api/automation-identities/:id/entry`); the audit history stays.

Each credential binds the customer's current directory. A directory change requires a newly reviewed credential. Administrators can issue an MSP credential with `tenantIds: ["*"]` and an optional `customerTags` array. An empty or omitted array grants all customers. A nonempty array matches against the customer's `automationScopeTags`, which are separate from notification tags. The API checks current automation scope tags on every request. Existing customers keep their directory binding. A customer added after issuance gains a binding on first authorized use. The identity response includes `customerScope: "all" | "tags"` and `customerTags` for MSP credentials. `GET /customers` lists the permitted customers for any authenticated credential.

Administrators read or edit automation scope tags at `/api/automation/scope/customers/:tenantId/tags`. `GET` returns `{id, directoryId, automationScopeTags}`. `PUT` takes `{expectedDirectoryId, automationScopeTags}` and returns the same view. Use `null` for the local workspace's directory. Tags are normalized to lowercase. The audit records credential selectors at issuance, new directory bindings on first use, and each tag change with the active identities whose tag access changed.

Revocation is immediate for new requests and is checked again before queued local imports and before each desired-configuration write, including after Graph token acquisition and on retries. Administrators can revoke while storage maintenance blocks other mutations. Revocation cannot undo a write already accepted by Intune.

Interactive sessions cannot authenticate the automation API; bearer credentials cannot authenticate browser APIs or manage credentials. Browser CSRF, operator roles and customer portal restrictions remain in force. HTTPS is required except for loopback fixtures. Per-credential limits persist across restarts, with an additional bounded unauthenticated request limit.

## Contract and scope

The supported root is `/api/automation/v1`. [OpenAPI 3.1 contract](automation-openapi.json), [portable profile schema](portable-profile-v1.schema.json), and [portable desired schema](portable-desired-v1.schema.json) are included with the release. Authenticated clients can also GET `/api/automation/v1/openapi.json`. API v1 and document schema v1 are independent of the console release number.

| Action | Permission |
| --- | --- |
| List/export profiles; validate portable structure | `profiles:read` |
| Resolve explicit bindings and create an import plan | `profiles:plan` |
| Queue an exact reviewed local profile import | `profiles:apply` |
| Read or collect drift evidence; export desired intent | `drift:read` |
| Review reconciliation or portable desired import | `drift:plan` |
| Queue a reviewed desired plan | `drift:apply` |
| Read durable job status | `jobs:read` |
| Read cached deployment reporting through `GET /customers/:tenantId/reporting` | `reporting:read` |
| Read cached risk findings through `GET /customers/:tenantId/risk` | `risk:read` |
| Read `{issues}` through `GET /customers/:tenantId/update-health` | `update-health:read` |
| Read cached software discovery inventory through `GET /customers/:tenantId/inventory` | `inventory:read` |
| Review and dispatch a profile build | `builds:write` |
| Review and dispatch a build publication | `publishes:write` |
| Review and dispatch a rollout change | `rings:write` |
| Preview and review a single-customer campaign | `campaigns:write` |
| List a customer's package and deployment jobs and read one | `package-jobs:read` |
| Read platform version, available release, update operation, history and blockers | `platform:read` |
| Check, prepare, install and recover platform releases | `platform-updates:write` |
| Read the certificate of the console and its deployments | `platform-certificate:read` |
| Replace the certificate of the console | `platform-certificate:write` |

`platform:read`, `platform-updates:write`, `platform-certificate:read` and `platform-certificate:write` apply to the whole installation. A credential that holds only these actions needs no customer: send `tenantIds: []` or omit it. A credential with any customer action still needs a customer selection. The console's credential form hides the customer selection when only platform actions are selected, and lists such credentials as "Whole installation"; a customer selection sent through the API for a platform-only credential is dropped. Only administrators can create or revoke credentials. Expiry, revocation and the per-minute request limit apply to platform actions as to any other.

`GET /customers/:tenantId/package-jobs` lists the customer's package and deployment jobs, newest first, with optional `status`, `kind`, `limit=1..100` and `after` (the previous `nextCursor`). `GET /customers/:tenantId/package-jobs/:id` reads one. Both return progress fields only, without recipes, settings or results. `GET /customers/:tenantId/jobs/:id` remains the status of this credential's own automation jobs.

Profile lists accept `limit=1..100` and an opaque `after` profile-ID cursor returned as `nextCursor`. Export responses include the optimistic revision hash and ETag. Create/update plans require the current revision, or `absent` for a new profile, and an explicit customer directory mapping. A profile plan expires after one hour; desired plans retain their shorter expiry from the desired-configuration service. Execution requires the exact returned review digest and revision. Changed configuration, changed content, expired authorization or conflicting lifecycle work stops execution for review.

Persisted plan/execute operations require `Idempotency-Key`. Retry the same request with the same key. Different content under a used key is rejected; repeated execution cannot create another job for the same plan. A process stopping during asynchronous desired-plan creation can leave an uncertain planning attempt, which is reported for review rather than silently producing a second plan. Profile jobs are transactional local operations; queued work survives restart. Desired jobs expose the existing per-step reconciliation journal. Partial desired writes require review through the console before resumption. A revoked credential cannot resume them.

## Reviewed operational writes

Open **Automation → API access & reviews**. **Waiting for your approval** lists the open requests of the customers you can manage. Choose **Review**, or open a finished request by its plan ID. Compare the reviewed effect and requested options, then approve the exact operation before its expiry. The requesting credential can use that approval to dispatch the operation. Administrators use the same page to issue credentials for selected customers, matching tags, or all current and future customers, and to manage the separate automation scope tags.

The bearer route base is `/api/automation/v1/customers/:tenantId/operations/:kind/plans`. A plan lasts 30 minutes. The credential can create the plan and read its status. An interactive console session must approve the exact digest before the credential can dispatch it. For campaigns the approver must be an administrator or all-customer operator. Other operation approvals require an administrator or an operator with access to the customer. The server checks the approver’s current access, customer directory and credential again before dispatch. Once dispatched, jobs, rings and campaign targets follow the console work queues and their existing lifecycle checks.

| Route | Request and response |
| --- | --- |
| Console `GET /api/session` | Returns the actor's role, customer scope, and `csrf` for the approval request. |
| Console `GET /api/tenants` | Lists customers for the browser's customer selector. |
| Bearer `POST` to the base | Takes `{resourceId, expectedDirectoryId, request}` and an `Idempotency-Key`. Returns HTTP 201 and a plan including `id`, `tenantId`, `operation`, `resourceId`, `resourceRevision`, `request`, `preview`, `reviewDigest`, `expiresAt`, and `status`. |
| Bearer `GET` at the base plus `/:id` | Returns the owned plan and status. |
| Console `GET /api/tenants/:tenantId/automation/operations/:kind/plans/:id` | Returns the plan for interactive review. The browser needs the plan ID, operation kind and customer ID. |
| Console `POST` to that review URL plus `/approve` | Accepts `{reviewDigest}` with the standard CSRF token. Returns the approved plan, including `approvedBy` and `approvedAt`. |
| Bearer `POST` to the base plus `/:id/execute` | Takes `{reviewDigest}` and an `Idempotency-Key`. Returns HTTP 202 and the plan with dispatch `result`. |

| `kind` | `resourceId` | `request` |
| --- | --- | --- |
| `builds` | Profile ID | `{}`. The preview identifies the known version or says discovery will precede the build. |
| `publishes` | Build ID | `{updatesOnly, allowDuplicate?, overrideId?}`. The regular publication readiness, duplicate and validation-override checks apply. |
| `rings` | Publication ID for `start`, rollout ID otherwise | `{action: "start", rings}`, `{action: "approve", index}`, or `{action: "pause" | "resume" | "cancel"}`. The console validates live group targeting and ring prerequisites. |
| `campaigns` | Campaign preview ID | `{revision, targetIds}`. Select ready targets from the reviewed preview. |

Obtain the campaign preview through `POST /api/automation/v1/customers/:tenantId/operations/campaigns/preview`. Send `expectedDirectoryId`, `appSetId`, `stage`, and the optional console campaign fields `overwrite`, `replacePaths`, `overrideReason`, `updatesOnly`, `automation`, and `assignmentMode`. The server uses the customer in the route. The response contains `{id, revision, expiresAt, name, stage, targets}` with `{id, recipeId, name, ready}` per target. The subsequent operation plan binds the selected targets and the current app-set revision. The native campaign preview can expire before the operation plan.

Operation status is `planned`, `approved`, `executing`, `applied`, or `failed`. `applied` means the operation was dispatched or the requested local action was recorded. Results identify the resulting job, publication, rollout, or campaign. Retry a lost response with the original idempotency key. A process interruption can leave a plan `executing`; inspect the console state before creating another plan.

## Platform updates

An agent or script can install a release without access to the server's operating system. The routes call the same service as **Settings → Platform updates**, with the same rules; see [platform updates](PLATFORM-UPDATES.md). Unlike the reviewed operational writes above, they need no console approval: issuing `platform-updates:write` authorizes the credential to restart the production server. The write routes answer with the same status as `GET /platform-updates`; `GET` itself still needs `platform:read`. The status never names a customer application or the backup location: running package work appears as "Package job".

| Route below `/api/automation/v1` | Action | Request |
| --- | --- | --- |
| `GET /platform-updates` | `platform:read` | Returns what the console's status shows: `version`, `check` with `candidate` (`version`, `publishedAt`, `sha256`, `bytes`, `key`), `operation` with `phase`, `step` and `failure`, `blockers`, and `jobs` with the update history and active platform work. |
| `POST /platform-updates/check` | `platform-updates:write` | `{}` |
| `POST /platform-updates/prepare` | `platform-updates:write` | `{key}` from `check.candidate.key`. The check must be less than one hour old. |
| `POST /platform-updates/install` | `platform-updates:write` | `{operationId, version}` of the prepared operation. Refused with HTTP 409 while work is listed in `blockers`. |
| `POST /platform-updates/recover` | `platform-updates:write` | `{operationId, version, confirm: true}` when `operation.recoveryAvailable` is true. Recovery can restart the service and roll back the database. |

The write routes return the same status view. Audit entries and the operation record the actor as `automation:<credential ID>`. A failed release check returns HTTP 200 with `check.status: "unavailable"` and its reason in `check.message`. These routes take no `Idempotency-Key`: a repeated prepare or install is refused by the operation's state, so read the status after a lost response. While an installation is running the console refuses other changes, and recovery remains available. The GitHub repository token is managed only in the console.

## Console certificate

A certificate manager can replace the certificate of the console's own HTTPS listener without access to the server's operating system. The change takes effect without a restart: new connections get the new certificate, and running jobs, open connections and sign-ins continue. **Settings → HTTPS → Renew certificate** uses the same path. Issuing `platform-certificate:write` authorizes the credential to replace this certificate and nothing else. Reading the status and a deployment needs `platform-certificate:read`.

| Route below `/api/automation/v1` | Action | Request |
| --- | --- | --- |
| `GET /platform-certificate` | `platform-certificate:read` | Returns `instanceId`, `platformVersion`, `hostname`, `port`, the served `certificate` (`fingerprint`, `notBefore`, `notAfter`, `dnsNames`, `chain`), the latest `deployment`, and `credential` with `expiresAt` (null for a credential that never expires) and the certificate `actions` it holds. |
| `POST /platform-certificate/deployments` | `platform-certificate:write` | `{deploymentId, expectedFingerprint, fingerprint, pfx, password}`. The ID is a UUID made by the caller. Fingerprints are SHA-256 with 64 lower-case hexadecimal digits: the certificate served now and the new one. `pfx` is base64 of at most 1 MiB. |
| `GET /platform-certificate/deployments/:deploymentId` | `platform-certificate:read` | Returns one of the latest 20 deployments. |

The PFX must contain the private key, the certificate and its issuing certificates. The certificate must cover the host name of the Console HTTPS address, permit Server Authentication and stay valid for more than one day. Its key must be RSA with at least 2048 bits, P-256 or P-384, and a key usage must include Digital Signature; browsers cannot connect otherwise. A PFX without issuing certificates is accepted only when the certificate is self-signed or its issuer is trusted on the server.

A deployment ends in one of three states. HTTP 202 with `installing` means that the outcome is not recorded yet; FLYTIMP finishes it by itself, so read the deployment again.

| State | Meaning |
| --- | --- |
| `installed` | A new TLS connection received the new certificate, and the next start loads it. |
| `restored` | The change failed. A new TLS connection received the previous certificate. |
| `failed` | FLYTIMP could not confirm the previous certificate. Check the console in a browser. |

`code` gives the reason: `WRITE_FAILED`, `LISTENER_CHECK_FAILED`, `INTERRUPTED` (FLYTIMP stopped during the change) or `RESTORE_FAILED`.

After a lost response, read the deployment or send the same request again. The same ID with the same fingerprints returns the existing deployment and never installs twice. A deployment that ended as `restored` or `failed` needs a new ID. If the console already serves the new certificate, the answer is `installed` without a change.

These refusals change nothing:

| HTTP status and `code` | Reason |
| --- | --- |
| 409 `CERTIFICATE_CHANGED` | The console serves another certificate than `expectedFingerprint`, or the certificate file on the server was changed or cannot be read. |
| 409 `DEPLOYMENT_RUNNING` | Another deployment is running. |
| 409 `DEPLOYMENT_CONFLICT` | The ID was already used with other fingerprints. |
| 409 `PLATFORM_BUSY` | A platform update or storage operation is running. Ordinary jobs do not block a deployment. |
| 409 `HOSTNAME_NOT_SET` | No Console HTTPS address is saved. |
| 409 `HTTPS_NOT_MANAGED` | FLYTIMP has no HTTPS listener of its own, for example in development. |
| 422 `CERTIFICATE_INVALID` | The PFX or its chain cannot be used. `error` names the reason. |
| 422 `HOSTNAME_MISMATCH` | The certificate does not cover the console host name, or that name changed in the meantime. |
| 422 `FINGERPRINT_MISMATCH` | The PFX contains another certificate than `fingerprint`. |
| 503 `LISTENER_CHECK_FAILED` | FLYTIMP could not check its own HTTPS listener. |

The audit log records requests, outcomes and these refusals with the actor `automation:<credential ID>`. Neither the PFX nor its password appears in the database, the audit log or an answer.

## MCP server for agents

`tools/flytimp-mcp.mjs` is a stdio MCP server for this API. It ships with the release, uses only Node 24 built-ins and runs on the agent's machine. Configure it through the environment:

| Variable | Value |
| --- | --- |
| `FLYTIMP_URL` | The console HTTPS origin. Plain HTTP is accepted for loopback only. |
| `FLYTIMP_TOKEN_FILE` | A file holding the automation credential. Restrict it to the account that runs the agent. |
| `FLYTIMP_TOKEN` | The credential itself, when a secret store injects it. Takes precedence over the file. |
| `FLYTIMP_CA_FILE` | Optional PEM certificate to trust for a self-signed console certificate. TLS verification stays on. |

An MCP client configuration looks like this; supply your own values:

```json
{
  "mcpServers": {
    "flytimp": {
      "command": "node",
      "args": ["tools/flytimp-mcp.mjs"],
      "env": {
        "FLYTIMP_URL": "https://console.example.invalid",
        "FLYTIMP_TOKEN_FILE": "flytimp-token.txt",
        "FLYTIMP_CA_FILE": "console-ca.pem"
      }
    }
  }
}
```

| Tool | Arguments | Action |
| --- | --- | --- |
| `platform_status` | none | `platform:read` |
| `platform_check` | none | `platform-updates:write` |
| `platform_prepare` | `key` | `platform-updates:write` |
| `platform_install` | `operationId`, `version` | `platform-updates:write` |
| `platform_recover` | `operationId`, `version`, `confirm` | `platform-updates:write` |
| `platform_wait` | optional `operationId`, `timeoutSeconds` | `platform:read` |
| `jobs_list` | `customerId`, optional `status`, `kind`, `limit`, `after` | `package-jobs:read` |
| `job_get` | `customerId`, `jobId` | `package-jobs:read` |

API refusals return as tool errors with the API's message. `platform_wait` reads the status every five seconds until the operation is prepared, completed, failed or waiting for recovery, for at most 30 minutes. It keeps waiting while the console is unreachable or in maintenance. An MCP client with a shorter tool timeout can pass `timeoutSeconds` and call it again; the server-side operation is unaffected.

### Install a platform release from an agent

1. As an administrator, create a credential with `platform:read` and `platform-updates:write` and a short expiry. Add `package-jobs:read` and the customers whose jobs the agent should inspect. Store the value in the agent's secret store or token file.
2. Call `platform_check`. Continue when `check.status` is `available`, and review `check.candidate.version` and its notes.
3. Call `platform_prepare` with `check.candidate.key`, then `platform_wait`. Continue when the phase is `prepared`.
4. Call `platform_status` and wait until `blockers` is empty.
5. Call `platform_install` with the operation's `operationId` and `version`, then `platform_wait` with the same `operationId`.
6. Verify the result: the phase is `completed` and the installed `version` equals the release. Optionally call `jobs_list` with `status: "failed"` for each customer.
7. If the phase is `failed`, read `operation.failure`. When `operation.recoveryAvailable` is true, call `platform_recover` with `confirm: true`, then `platform_wait` again.

The installation must already run a release that includes these routes; install that first release from the console.

## Portable documents and bindings

Portable profile files contain versioned recipe settings. By default, install and uninstall arguments, authored scripts, installer URLs, and icon URLs export as symbolic bindings. To inline selected fields, pass a comma-separated query such as `?inline=installArgs,postInstallScript` to profile export, or use the CLI's `export --inline installArgs,postInstallScript` option. The selection contains field names only. The export retains a binding if a selected field contains recognizable credentials and reports `{field, reason: "credential-like-content"}` in `inlineWarnings`. YAML responses use the `X-FLYTIMP-Inline-Warnings` header. The CLI writes these warnings to stderr and keeps the JSON document usable.

The parser rejects recognizable credentials in opt-in fields. Detection covers named arguments, assignments and headers, HTTP and SQL command-line credentials, including MySQL passwords attached to `-p`, plaintext PowerShell secure-string conversions, common token and private-key formats, and credentialed URLs. Registry paths in key-named settings are accepted. URL checks cover user information, credential query parameters and fragments, token path segments, and Slack and Teams webhook URLs. Review selected content for unlabeled or indirect credentials before opting in. Customer-owned connection and upload IDs and embedded icon data remain symbolic. Existing documents with explicit bindings still import. Keep mapping values in the CI secret store. Plan responses include reference fingerprints, and resolved recipes are encrypted. [Portable profile schema](portable-profile-v1.schema.json)

Legacy v1 Company Portal settings and MSIX dependency descriptors still accept inline values. When these fields contain a credentialed URL, export, validation, and plan responses show a binding and an `inlineWarnings` entry. The import plan encrypts the original resolved value. API and CLI validation report these presentation changes in `redactedFields`. `requiredBindings` lists only the aliases the submitted document already declares. Use that list when planning the original input. To plan the redacted document returned by the API, supply the references declared in that document. Offline `validate` and `diff` report the same warnings.

Importing a profile changes its local configuration only. It preserves profile identity and history, validates scripts without executing them, checks custom content ownership and respects lifecycle locks. It does not enqueue discovery, builds, publication or assignment. Source changes invalidate the old release discovery record. Existing customer subscriptions retain their settings and may act on the changed profile during a future scheduled cycle. Import does not adopt changes into an MSP shared baseline; desired drift remains separately reviewable.

Portable desired configuration includes explicitly owned application/profile fields and symbolic references for customer resources, groups, filters and private profile values. It excludes unowned live settings. Import registers local desired intent through reviewed `set-desired` steps. Applying that import does not modify Intune. Collect a fresh drift snapshot and separately review `restore-desired` choices to change live configuration. `adopt-live` and `leave-unmanaged` retain their existing ownership semantics. Missing permissions never become empty or compliant configuration.

JSON and YAML inputs use a bounded YAML core parser: duplicate keys, aliases, custom tags and oversized documents are rejected. Offline validation checks the portable schema; server planning additionally checks actual recipe semantics, private mappings, customer content and lifecycle state. Review document changes and binding fingerprints together.

## CLI workflow

Use Node 24 or newer and the installed console dependencies. Keep the token out of shell arguments and logs. Set `FACTORY_URL` to the console HTTPS origin and `FACTORY_AUTOMATION_TOKEN` through CI secret injection. Trust the console CA with the standard Node CA configuration, such as `NODE_EXTRA_CA_CERTS`; TLS verification is never disabled by the CLI. Redirects are rejected so bearer credentials cannot be forwarded to another origin.

```powershell
node tools/automation-cli.mjs validate --file profile.yaml
node tools/automation-cli.mjs diff --before previous.yaml --after profile.yaml
node tools/automation-cli.mjs plan --file profile.yaml --mapping private-mapping.json --customer customer-key --key build-42-plan --out reviewed-plan.json
node tools/automation-cli.mjs apply --plan reviewed-plan.json --review-digest REVIEWED_DIGEST --customer customer-key --key build-42-apply --out job.json
node tools/automation-cli.mjs status --job JOB_ID --customer customer-key
```

Plan a directory with `plan --dir profiles --mapping private-mappings.json --customer customer-key --key stable-plan-key --out plans.json`. The CLI reads up to 100 top-level `.yaml`, `.yml`, or `.json` deployment profile files in filename order. The mapping object is keyed by filename, including the extension. Each value contains that file’s customer mapping. The output is an `AutomationProfilePlanBundle` with `version`, `customer`, and `items: [{file, plan}]`.

After review, use `apply --plan plans.json --review-digests approvals.json --customer customer-key --key stable-apply-key --wait --timeout 600`. The digest file maps each input filename to its exact approved digest. `apply --dir` accepts a directory of individual JSON plans with digests keyed by plan filename. Every digest is checked before the first submission. Submissions are independent and use stable per-file idempotency keys. Retry a partly submitted batch with its original key. Batch results contain `items: [{file, job}]`.

Add `--wait` to `apply`, `drift-apply`, `status`, or `drift-status` to poll at two-second intervals. Use `--timeout` for a total deadline of 1–3,600 seconds, with 600 seconds by default. Waiting requires the `jobs:read` scope. Exit codes are `0` for success or successful submission, `1` for invalid input or an API/transport error, `2` for a wait timeout, and `3` for a failed, cancelled, blocked, or interrupted job.

The private profile mapping contains `expectedDirectoryId`, `expectedRevision`, optional `profileId`, and `bindings` keyed by the document's symbolic aliases. Fetch the revision from the profile list or export response. New profile imports omit `profileId` and use `expectedRevision: "absent"`. The CLI requires an explicit reviewed digest instead of automatically applying a newly generated plan.

Desired workflows use `inspect --app APP_ID`, `desired-export --app APP_ID`, `desired-plan --file desired.yaml --mapping private-desired-mapping.json --app APP_ID`, `drift-plan --mapping reviewed-choices.json --app APP_ID`, `drift-apply --plan reviewed-plan.json --review-digest DIGEST`, and `drift-status --job PLAN_ID`. Supply `--customer` and stable `--key` for planning/execution. Desired mappings contain `snapshotId`, `expectedDesiredRevision`, `reason`, and `mappings`; reconciliation choices contain the snapshot, revision, reason, and explicit field/action pairs. Offline `validate` and `diff` accept both document kinds.

## Authorization and limits

Live Graph writes, notification delivery and installation on devices remain unverified by the offline checks.

Drift and desired import routes use the desired-configuration service. It checks write authorization before each local or remote commit. The Graph transport checks again after token acquisition and before every mutation retry.

References include [OpenAPI 3.1.1](https://spec.openapis.org/oas/v3.1.1.html), [YAML parsing options](https://eemeli.org/yaml/#parse-options), [Node timing-safe comparison](https://nodejs.org/api/crypto.html#cryptotimingsafeequala-b). Existing desired-state Graph dependencies and beta limitations are documented in the desired-configuration guide.
