# FLYTIMP · Optional signing and update-only deployments

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Select the customer workspace before configuring signing or update-only delivery. A build captures that customer's settings; changing a policy does not modify an existing build or publication.

## Code signing

Signing is **off by default** and is independent of the recipe's vendor-installer signature requirement and the certificate used to authenticate to Entra.

1. Obtain an RSA Authenticode certificate with the **Code Signing** enhanced key usage (`1.3.6.1.5.5.7.3.3`). An enterprise CA certificate is supported if its chain is trusted. Import it with its private key into **Local Computer → Personal → Certificates** on the Windows packaging worker (`certlm.msc`). Keep the private key non-exportable where possible.
2. Give the service account access to that private key through **All Tasks → Manage Private Keys**. The supplied installation runs the worker as SYSTEM. The provider must work without a PIN prompt or interactive login. Cloud signing services and interactive hardware-token flows are not integrated.
3. Deploy the public signing certificate to **Local Computer → Trusted Publishers** on target devices, and the issuing CA chain to the appropriate trusted root/intermediate stores. Trust the chain on the packaging worker too. Do not distribute the private key to clients. Account for the upstream PSADT publisher if your endpoint policy requires trusting every toolkit script.
4. As a platform administrator, open **Settings → Code signing → Load certificates**. Select the certificate and choose **Validate certificate**. This checks validity dates, code signing usage, trust and RSA private-key access under the worker identity. It does not claim endpoint trust or timestamp-server availability.
5. Set the Authenticode timestamp endpoint, check **Sign new packages**, then **Save signing policy**. The default is `http://timestamp.digicert.com`. Windows PowerShell's signing command requires an HTTP endpoint; the signed timestamp itself is verified. A missing timestamp fails the build.
6. Build a fresh package and open **Applications → Packages & jobs → Details**. Its `codeSigning` evidence records the signing identity, expiry, SHA256 hashes of signed files and timestamp signer. Publish and test on a pilot device whose trust stores are configured.

The worker signs `Invoke-AppDeployToolkit.ps1`, PowerShell files in the deployment's Config, Strings and Extensions directories, and the external Intune detection and requirement scripts. It retains upstream toolkit and installer signatures. Signing happens before `.intunewin` creation; the Intune container itself is not an Authenticode executable. Invalid signatures, an unexpected signer or missing timestamps stop the build. Detection/requirement hashes and signatures are checked again before upload.

For signed builds, both Intune script rules have **Enforce script signature check = Yes**. Unsigned builds keep it off. Signing does not change device execution policies or WDAC/AppLocker rules. Administrators alone can change signing policies; customer operators can build using the approved policy. Private keys are never uploaded through the web platform or placed in build artifacts. Tenant-specific certificate selection is included in MSP campaign snapshots.

Certificates and private-key permissions belong to the Windows worker, so an application backup does not transfer them to a new VM. Import the certificate securely on the replacement worker, establish trust and revalidate each enabled customer policy before resuming builds. Old artifacts keep their original signing identity.

References: [PowerShell Authenticode signing](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/set-authenticodesignature), [Intune Win32 script signature checks](https://learn.microsoft.com/en-us/mem/intune-service/apps/apps-win32-add).

## Update an app only where it is already installed

In **Applications → Packages & jobs → Publish**, choose **Update existing installations only**. The resulting Intune app name ends with **(Update)**. It is a separate Win32 app with the same installer and icon, version detection, and an additional PowerShell requirement. For All users packages, it evaluates the machine installation in native Windows architecture. Current user packages use that user's registration and execution scope; see [Installation context](INSTALLATION-CONTEXT.md).

| Matching installation on the device | Update requirement | Detection | Result |
| --- | --- | --- | --- |
| Absent | False | Not detected | No installation |
| Older than the package | True | Not detected | Update is eligible |
| Same version | False | Detected | No action |
| Newer version | False | Detected | No downgrade |
| Version unreadable/non-numeric | False | Not detected | No automatic update; review recipe |

Versions are normalized numerically, including shortened forms such as `1.2` and `1.2.0.0`. If matching older and newer copies are both found, the newer copy blocks the update. The installer must support upgrading the existing version and installation variant; the requirement does not make an incompatible installer compatible.

For All users packages, generated detection checks MSI related products through UpgradeCode and configured file-version/HKLM uninstall probes. It does not use `Win32_Product` or require an existing Intune app record. A matching machine-wide app installed manually can therefore qualify. Current user packages check their own supported registration scope and cannot use a different user's installation as eligibility. Different editions, architectures, channels and version-specific registrations need matching detection and installer behavior.

For fresh installation or an available Company Portal app, publish a separate **Installation / Company Portal** app. Automatic publication can follow Install and Update purposes or a reviewed selected purpose. Check the policy's coverage under the application's Overview; see [Updates and management](MANAGEMENT-AND-UPDATES.md).

## All Devices and update rings

Open **Update rings → Configure rings**. Use selected device groups for pilot/validation stages, then choose **All Devices (final ring)** for production. All Devices is also valid as the only ring. It uses Intune's built-in target, with Required intent; no synthetic group or group ID is needed. Choose device-group exclusions where needed, and keep pilot groups out of exclusions.

All Devices is restricted to the last stage so it cannot bypass earlier pilot stages. Its delay starts after the preceding stage is assigned; operator approval is an additional gate. Earlier assignments remain in place. An All Devices assignment still evaluates the app's update requirement, so absent apps stay absent. With an installation-purpose app, Required + All Devices will instead install the app where missing.

Pause prevents future assignments and does not remove an existing All Devices assignment. Exclusions apply across the Intune app. Use device groups for device exclusions; mixing user and device groups has different Intune targeting semantics. Ring timing alone does not verify installation success: review the pilot results before approval. Existing native assignments are reused when retrying to avoid duplicates.

References: [Patch My PC's Apps vs Updates behavior](https://patchmypc.com/kb/intune-apps-vs-intune-updates/), [Microsoft Graph All Devices assignment target](https://learn.microsoft.com/en-us/graph/api/resources/intune-shared-alldevicesassignmenttarget?view=graph-rest-1.0).

## Test in a customer tenant

Use isolated Windows test devices with the app absent, an older version installed manually, the same version, and a newer version. Publish an update-only build and assign a pilot device group. Confirm only the older version becomes eligible, that the upgrade works, and that the icon, PSADT logs, detection and uninstall behavior are correct. For signed builds, also confirm the published script rules enforce signatures and the intended trust chain is present on clients. Approve the final All Devices stage only after this pilot succeeds.

Verify the actual signing certificate and deployment in the target tenant. Local script checks cannot confirm either outcome.
