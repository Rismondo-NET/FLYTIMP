# FLYTIMP · Disposable VM package validation

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

The console can run exact package payloads inside designated disposable Proxmox Windows guests. Each scenario gets a fresh full clone. QEMU Guest Agent transfers the files without a network interface, runs the validation script as SYSTEM, collects results and performs ownership-checked cleanup. This feature is disabled until an administrator configures a lab. The packaging server is not a test endpoint.

## Prepare a lab

This runner executes as SYSTEM. Current user packages need a designated standard-user endpoint workflow and cannot receive user-lifecycle evidence from these scenarios. A native ARM64 profile also needs a matching ARM64 test environment. See [Installation context](INSTALLATION-CONTEXT.md) and [ARM64](ARM64.md).

1. Create an unjoined Windows test guest with no production credentials, data, mapped storage or passthrough devices. Install QEMU Guest Agent and verify that its Windows service runs as SYSTEM. Install the prerequisites required by your package and PSADT. Do not use the packaging VM; protect its VM ID in the lab configuration.
2. Inside that disposable guest, run `tools/Prepare-ValidationTemplate.ps1 -Marker <new-UUID> -ConfirmDisposable`. Preserve the UUID for registration. The script refuses domain/Entra joined guests; it does not remove credentials or sanitize an existing machine.
3. Shut down the guest and convert it to a Proxmox template. Give it a name beginning with `factory-validation-template-` and the tag `factory-disposable-template`. Remove network interfaces. A registered isolated bridge may be used during template preparation, but every clone has its NICs removed before boot. Host hooks, injected credentials and device passthrough are rejected.
4. In **Automation → Test machines → Configure Proxmox lab**, enter the HTTPS origin, dedicated API token and, for a private CA, its PEM certificate. TLS certificate verification is always enabled. The token is encrypted at rest with the console master key. Set a dedicated disposable VM range beginning at 900000, protected VM IDs, timeout and maximum payload size. The server permits one active run globally.
5. Grant the dedicated token the Proxmox permissions required to read the selected template/node, create full clones into the chosen storage, configure/power/delete those clones and use their Guest Agent file/exec APIs. Proxmox versions differ in Guest Agent privilege names; use the permissions shown by your server's API documentation and restrict ACLs to the lab. Do not reuse production administration credentials. The console never changes Proxmox ACLs.
6. Register the stopped template with its node, VM ID, marker UUID and native guest architecture. Registration binds the complete template configuration and connection revision. Changing the connection invalidates registrations. Configuration changes are refused while a run or cleanup remains unfinished.

## Run and interpret a test

In **Automation → Test machines**, choose **Request validation** and select a profile and exact build. The comparison pickers show eligible older and newer builds of that variant.

Rebuild packages created before source manifests were introduced. A run requires intact package/script hashes and a complete manifest of relative source paths, sizes and SHA256 digests. The runner rechecks files before transfer and verifies them again in the guest. Comparison packages must belong to the same application variant and have numerically ordered versions.

Choose a build and scenarios, then explicitly confirm creation and cleanup of disposable clones. Supported scenarios are clean install, upgrade, uninstall, declared repair, detection, update-only absent/older/equal/newer applicability, and reboot. Upgrade and update-older require a previous build; update-newer requires a newer build. Comparison installs are checked with their own detection scripts before judging the current requirement. Unsupported repair stops the request.

**Refresh progress** shows scenario and cleanup state; **Review results** includes guest environment, action exit codes, detection observations and bounded logs. Evidence is tied to the build identity, scenario definitions, runner hash and run identity. Simulated transport creates only simulated evidence. It cannot satisfy an endpoint publication gate. A failed or blocked test is never promoted to a passing result. A completed run means orchestration and cleanup finished; inspect each scenario's result.

Native ARM64 passing evidence requires a native ARM64 Windows guest and, except for the absent-app scenario, an installed architecture probe. x64 emulation is not ARM64 endpoint validation. See [ARM64](ARM64.md).

The [validation build-candidates API](#build-candidates-api) can filter by deployment profile and by the selected build’s previous or newer versions. Run requests still verify the exact package artifacts.

## Interruption and cleanup

Cancel stops subsequent guest actions and schedules cleanup. An operation already submitted may finish; the next operation and evidence attachment recheck cancellation. Restarted runs are cleaned up rather than silently rerunning an interrupted installer. Current and comparison package artifacts remain protected while validation or cleanup needs them.

Cleanup checks the disposable range, protected IDs, clone name and ownership marker before stopping or deleting a VM. It waits for clone/delete tasks. Unknown ownership or a lost clone response without enough evidence produces `cleanup-blocked`; no unrelated VM is deleted. An administrator can inspect Proxmox and then select **Retry verified cleanup**. Cancellation does not grant permission to delete a different VM with the same ID.

Transfers are bounded in chunks, including large comparison manifests. Configure timeout and payload limits for the size of the source trees and Guest Agent throughput. Logs are bounded; this is not an unrestricted log archive. Interactive deferrals, user desktop shortcuts and all signing scenarios still need dedicated endpoint procedures; the current unattended runner does not certify them.

## Limits

A registered template and a successful package build do not establish endpoint installation or removal. Check the scenario results and cleanup status for each run. Native ARM64 remains unverified.

References: [Proxmox API viewer](https://pve.proxmox.com/pve-docs/api-viewer/), [Proxmox Guest Agent API implementation](https://git.proxmox.com/?p=qemu-server.git;a=blob;f=PVE/API2/Qemu/Agent.pm), [PSADT requirements](https://psappdeploytoolkit.com/docs/4.1.x/getting-started/requirements).

## Build candidates API

Routes are relative to `/api/tenants/:tenantId` unless written with `/api`. Customer routes require access to the selected workspace. Writes also require a console operator or administrator and a valid CSRF token.

- `GET /vm-validation/build-candidates?recipeId=...&buildId=...&purpose=current|previous|newer` returns `{builds: [{id, recipeId, name, version, architecture, createdAt}]}`. All filters are optional for `current` (the default); `previous` and `newer` require an exact build ID. The service filters retained builds with a manifest by customer and selected profile. For comparisons it also filters by application variant and the VM workflow’s numeric version ordering. It checks up to 600 of the newest matching snapshots for provenance and returns up to 200 with a build identity. Requesting a run still verifies actual artifacts and eligibility.
