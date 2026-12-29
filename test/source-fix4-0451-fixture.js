// Frozen verbatim from SQLite JSON written by real Catalogue/Worker/recordSourceIssue at 0.45.1.
// Manifest inputs: WinGet 1.0.0, user x64 wix + machine x64 nullsoft (wix filter); machine arm64 inno (x64 profile); empty Installers.
// Successful history uses machine x64 nullsoft. Never hand-edit literals.
export const history0451 = {
  zero: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {},
        applicationId: 'ebbd5bc6affb44558aebe9503c1605af5a9c60ad51e763ed52e43e87ebdedc8a',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: 'c953693b-da6b-4e98-b953-93abe7ea449a',
        updatedAt: '2026-10-08T11:17:00.024Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [],
        },
        startedAt: '2026-10-08T11:17:00.014Z',
        sourceIssueFingerprint: '5af82fb241122f08893342129ba60f8c52e9733cc57bf491d61784517335a1e7',
        finishedAt: '2026-10-08T11:17:00.022Z',
        error: 'No machine-compatible installer variant: the source returned no candidates.',
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '5af82fb241122f08893342129ba60f8c52e9733cc57bf491d61784517335a1e7',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: 'ebbd5bc6affb44558aebe9503c1605af5a9c60ad51e763ed52e43e87ebdedc8a',
          manifestVersion: '1.0.0',
          recipeRevision: '77a3b3b8eb90a04bca2b119d7b9490d08374e5ab6e2dd44c570fa9c0747b3f66',
          variants: [],
        },
        message: 'No machine-compatible installer variant: the source returned no candidates.',
        details: {
          alternatives: [],
        },
        firstSeenAt: '2026-10-08T11:17:00.016Z',
        lastCheckedAt: '2026-10-08T11:17:00.016Z',
        updatedAt: '2026-10-08T11:17:00.018Z',
      },
    ],
    release: [],
  },
  zeroDismissed: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {},
        applicationId: 'ebbd5bc6affb44558aebe9503c1605af5a9c60ad51e763ed52e43e87ebdedc8a',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: '2dbfa2c7-3171-4534-aed0-b61ca792792a',
        updatedAt: '2026-10-08T11:17:00.024Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [],
        },
        startedAt: '2026-10-08T11:17:00.014Z',
        sourceIssueFingerprint: '5af82fb241122f08893342129ba60f8c52e9733cc57bf491d61784517335a1e7',
        finishedAt: '2026-10-08T11:17:00.022Z',
        error: 'No machine-compatible installer variant: the source returned no candidates.',
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '5af82fb241122f08893342129ba60f8c52e9733cc57bf491d61784517335a1e7',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: 'ebbd5bc6affb44558aebe9503c1605af5a9c60ad51e763ed52e43e87ebdedc8a',
          manifestVersion: '1.0.0',
          recipeRevision: '77a3b3b8eb90a04bca2b119d7b9490d08374e5ab6e2dd44c570fa9c0747b3f66',
          variants: [],
        },
        message: 'No machine-compatible installer variant: the source returned no candidates.',
        details: {
          alternatives: [],
        },
        firstSeenAt: '2026-10-08T11:17:00.016Z',
        lastCheckedAt: '2026-10-08T11:17:00.016Z',
        updatedAt: '2026-10-08T11:17:00.028Z',
        dismissedAt: '2026-10-08T11:17:00.026Z',
        dismissedBy: 'op',
      },
    ],
    release: [],
  },
  decision: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {
          installerType: 'wix',
        },
        applicationId: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[["installerType","wix"]],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: '3e8b566d-23e5-4778-bbc8-95ec403e11e0',
        updatedAt: '2026-10-08T11:17:00.024Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        startedAt: '2026-10-08T11:17:00.014Z',
        sourceIssueFingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        finishedAt: '2026-10-08T11:17:00.022Z',
        error:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
          manifestVersion: '1.0.0',
          recipeRevision: '4643f338a0dfcce7500cf120c916ecb5dc92acf3372fe06aa1b59710df5569ae',
          variants: [
            {
              version: '1.0.0',
              type: 'exe',
              scope: 'machine',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'nullsoft',
              uri: 'https://example.test/x64-nullsoft.exe',
              metadata: {
                scope: 'machine',
                locale: '',
                installerType: 'nullsoft',
              },
              supported: true,
            },
            {
              version: '1.0.0',
              type: 'msi',
              scope: 'user',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'wix',
              uri: 'https://example.test/x64-wix.exe',
              metadata: {
                scope: 'user',
                locale: '',
                installerType: 'wix',
              },
              supported: true,
            },
          ],
        },
        message:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        firstSeenAt: '2026-10-08T11:17:00.016Z',
        lastCheckedAt: '2026-10-08T11:17:00.016Z',
        updatedAt: '2026-10-08T11:17:00.018Z',
      },
    ],
    release: [],
  },
  decisionDismissed: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {
          installerType: 'wix',
        },
        applicationId: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[["installerType","wix"]],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: '146e8546-af20-40f5-8f82-a3561c1764a8',
        updatedAt: '2026-10-08T11:17:00.024Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        startedAt: '2026-10-08T11:17:00.014Z',
        sourceIssueFingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        finishedAt: '2026-10-08T11:17:00.022Z',
        error:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
          manifestVersion: '1.0.0',
          recipeRevision: '4643f338a0dfcce7500cf120c916ecb5dc92acf3372fe06aa1b59710df5569ae',
          variants: [
            {
              version: '1.0.0',
              type: 'exe',
              scope: 'machine',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'nullsoft',
              uri: 'https://example.test/x64-nullsoft.exe',
              metadata: {
                scope: 'machine',
                locale: '',
                installerType: 'nullsoft',
              },
              supported: true,
            },
            {
              version: '1.0.0',
              type: 'msi',
              scope: 'user',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'wix',
              uri: 'https://example.test/x64-wix.exe',
              metadata: {
                scope: 'user',
                locale: '',
                installerType: 'wix',
              },
              supported: true,
            },
          ],
        },
        message:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        firstSeenAt: '2026-10-08T11:17:00.016Z',
        lastCheckedAt: '2026-10-08T11:17:00.016Z',
        updatedAt: '2026-10-08T11:17:00.028Z',
        dismissedAt: '2026-10-08T11:17:00.026Z',
        dismissedBy: 'op',
      },
    ],
    release: [],
  },
  architecture: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {},
        applicationId: 'ebbd5bc6affb44558aebe9503c1605af5a9c60ad51e763ed52e43e87ebdedc8a',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: 'e849ef0d-1578-4562-96fd-cb5924c7c70d',
        updatedAt: '2026-10-08T11:17:00.024Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [],
        },
        startedAt: '2026-10-08T11:17:00.014Z',
        sourceIssueFingerprint: 'ddffcb0cb962269a68ce8c1159947d4aef44b50515d0d138a61ef07fdd97cc46',
        finishedAt: '2026-10-08T11:17:00.022Z',
        error: 'No machine-compatible installer variant: the source returned no candidates.',
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: 'ddffcb0cb962269a68ce8c1159947d4aef44b50515d0d138a61ef07fdd97cc46',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: 'ebbd5bc6affb44558aebe9503c1605af5a9c60ad51e763ed52e43e87ebdedc8a',
          manifestVersion: '1.0.0',
          recipeRevision: '77a3b3b8eb90a04bca2b119d7b9490d08374e5ab6e2dd44c570fa9c0747b3f66',
          variants: [
            {
              version: '1.0.0',
              type: 'exe',
              scope: 'machine',
              architecture: 'arm64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'inno',
              uri: 'https://example.test/arm64-inno.exe',
              metadata: {
                scope: 'machine',
                locale: '',
                installerType: 'inno',
              },
              supported: true,
            },
          ],
        },
        message: 'No machine-compatible installer variant: the source returned no candidates.',
        details: {
          alternatives: [],
        },
        firstSeenAt: '2026-10-08T11:17:00.016Z',
        lastCheckedAt: '2026-10-08T11:17:00.016Z',
        updatedAt: '2026-10-08T11:17:00.018Z',
      },
    ],
    release: [],
  },
  build: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {
          installerType: 'wix',
        },
        applicationId: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[["installerType","wix"]],null,null,null,null,null,null,null]',
          buildAfterDiscovery: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: '7000ed3e-5052-407d-a9f6-bca48bfabd6a',
        updatedAt: '2026-10-08T11:17:00.024Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        startedAt: '2026-10-08T11:17:00.014Z',
        sourceIssueFingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        finishedAt: '2026-10-08T11:17:00.022Z',
        error:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
          manifestVersion: '1.0.0',
          recipeRevision: '4643f338a0dfcce7500cf120c916ecb5dc92acf3372fe06aa1b59710df5569ae',
          variants: [
            {
              version: '1.0.0',
              type: 'exe',
              scope: 'machine',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'nullsoft',
              uri: 'https://example.test/x64-nullsoft.exe',
              metadata: {
                scope: 'machine',
                locale: '',
                installerType: 'nullsoft',
              },
              supported: true,
            },
            {
              version: '1.0.0',
              type: 'msi',
              scope: 'user',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'wix',
              uri: 'https://example.test/x64-wix.exe',
              metadata: {
                scope: 'user',
                locale: '',
                installerType: 'wix',
              },
              supported: true,
            },
          ],
        },
        message:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        firstSeenAt: '2026-10-08T11:17:00.016Z',
        lastCheckedAt: '2026-10-08T11:17:00.016Z',
        updatedAt: '2026-10-08T11:17:00.018Z',
      },
    ],
    release: [],
  },
  rebuild: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {
          installerType: 'wix',
        },
        applicationId: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[["installerType","wix"]],null,null,null,null,null,null,null]',
          buildAfterDiscovery: true,
          forceBuild: false,
          rebuildRevision: 'reviewed-revision',
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: 'c1dd5dd3-0e45-4b53-a5c1-98a4a5af01c2',
        updatedAt: '2026-10-08T11:17:00.024Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        startedAt: '2026-10-08T11:17:00.014Z',
        sourceIssueFingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        finishedAt: '2026-10-08T11:17:00.022Z',
        error:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
          manifestVersion: '1.0.0',
          recipeRevision: '4643f338a0dfcce7500cf120c916ecb5dc92acf3372fe06aa1b59710df5569ae',
          variants: [
            {
              version: '1.0.0',
              type: 'exe',
              scope: 'machine',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'nullsoft',
              uri: 'https://example.test/x64-nullsoft.exe',
              metadata: {
                scope: 'machine',
                locale: '',
                installerType: 'nullsoft',
              },
              supported: true,
            },
            {
              version: '1.0.0',
              type: 'msi',
              scope: 'user',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'wix',
              uri: 'https://example.test/x64-wix.exe',
              metadata: {
                scope: 'user',
                locale: '',
                installerType: 'wix',
              },
              supported: true,
            },
          ],
        },
        message:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        firstSeenAt: '2026-10-08T11:17:00.016Z',
        lastCheckedAt: '2026-10-08T11:17:00.016Z',
        updatedAt: '2026-10-08T11:17:00.018Z',
      },
    ],
    release: [],
  },
  buildDismissed: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {
          installerType: 'wix',
        },
        applicationId: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[["installerType","wix"]],null,null,null,null,null,null,null]',
          buildAfterDiscovery: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: 'ec4c218b-a679-4602-9fdf-d26fd6eee67e',
        updatedAt: '2026-10-08T11:17:00.030Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        startedAt: '2026-10-08T11:17:00.014Z',
        sourceIssueFingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        finishedAt: '2026-10-08T11:17:00.022Z',
        error:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        dismissedAt: '2026-10-08T11:17:00.028Z',
        dismissedBy: 'op',
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
          manifestVersion: '1.0.0',
          recipeRevision: '4643f338a0dfcce7500cf120c916ecb5dc92acf3372fe06aa1b59710df5569ae',
          variants: [
            {
              version: '1.0.0',
              type: 'exe',
              scope: 'machine',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'nullsoft',
              uri: 'https://example.test/x64-nullsoft.exe',
              metadata: {
                scope: 'machine',
                locale: '',
                installerType: 'nullsoft',
              },
              supported: true,
            },
            {
              version: '1.0.0',
              type: 'msi',
              scope: 'user',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'wix',
              uri: 'https://example.test/x64-wix.exe',
              metadata: {
                scope: 'user',
                locale: '',
                installerType: 'wix',
              },
              supported: true,
            },
          ],
        },
        message:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        firstSeenAt: '2026-10-08T11:17:00.016Z',
        lastCheckedAt: '2026-10-08T11:17:00.016Z',
        updatedAt: '2026-10-08T11:17:00.018Z',
      },
    ],
    release: [],
  },
  uncoded: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {},
        applicationId: 'ebbd5bc6affb44558aebe9503c1605af5a9c60ad51e763ed52e43e87ebdedc8a',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: 'faed1170-c08e-4694-b75c-d12e9414f156',
        updatedAt: '2026-10-08T11:17:00.020Z',
        startedAt: '2026-10-08T11:17:00.014Z',
        finishedAt: '2026-10-08T11:17:00.018Z',
        error: 'The underlying connection was closed: An unexpected error occurred on a send.',
      },
    ],
    sourceIssue: [],
    release: [],
  },
  uncodedSuccess: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {},
        applicationId: 'ebbd5bc6affb44558aebe9503c1605af5a9c60ad51e763ed52e43e87ebdedc8a',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: '50d7ab0c-6036-441c-8413-d0600f3f15df',
        updatedAt: '2026-10-08T11:17:00.020Z',
        startedAt: '2026-10-08T11:17:00.014Z',
        finishedAt: '2026-10-08T11:17:00.018Z',
        error: 'The underlying connection was closed: An unexpected error occurred on a send.',
      },
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'succeeded',
        createdAt: '2026-10-09T11:17:00.024Z',
        id: 'b209a84a-442e-43d1-ae90-5df4d28cdb8c',
        updatedAt: '2026-10-09T11:17:00.038Z',
        startedAt: '2026-10-09T11:17:00.028Z',
        finishedAt: '2026-10-09T11:17:00.036Z',
        result: {
          version: '1.0.0',
          uri: 'https://example.test/x64-nullsoft.exe',
          type: 'exe',
          architecture: 'x64',
          sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          source: 'winget',
          installerType: 'nullsoft',
          scope: 'machine',
          locale: '',
          installArgs: '/S',
          appsAndFeaturesEntries: [],
          productCode: '',
          supported: true,
          metadata: {
            scope: 'machine',
            locale: '',
            installerType: 'nullsoft',
          },
          compatible: true,
          code: null,
          reason: 'Source declares machine scope',
          sourceArchitecture: 'x64',
        },
      },
    ],
    sourceIssue: [],
    release: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        version: '1.0.0',
        uri: 'https://example.test/x64-nullsoft.exe',
        type: 'exe',
        architecture: 'x64',
        sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        source: 'winget',
        installerType: 'nullsoft',
        scope: 'machine',
        locale: '',
        installArgs: '/S',
        appsAndFeaturesEntries: [],
        productCode: '',
        supported: true,
        metadata: {
          scope: 'machine',
          locale: '',
          installerType: 'nullsoft',
        },
        compatible: true,
        code: null,
        reason: 'Source declares machine scope',
        sourceArchitecture: 'x64',
        discoveryKey:
          '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
        checkedAt: '2026-10-09T11:17:00.032Z',
        updatedAt: '2026-10-09T11:17:00.034Z',
      },
    ],
  },
  limitedSuccess: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {},
        applicationId: 'ebbd5bc6affb44558aebe9503c1605af5a9c60ad51e763ed52e43e87ebdedc8a',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: 'a87ca2fe-cdc6-41cd-8506-02ba1cbba48d',
        updatedAt: '2026-10-08T11:17:00.020Z',
        startedAt: '2026-10-08T11:17:00.014Z',
        finishedAt: '2026-10-08T11:17:00.018Z',
        error: 'Manifest source returned HTTP 429. Refresh the catalogue if this version moved.',
      },
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'succeeded',
        createdAt: '2026-10-09T11:17:00.024Z',
        id: 'e8fb23ec-d646-4b52-8a61-493ed50f82f6',
        updatedAt: '2026-10-09T11:17:00.038Z',
        startedAt: '2026-10-09T11:17:00.028Z',
        finishedAt: '2026-10-09T11:17:00.036Z',
        result: {
          version: '1.0.0',
          uri: 'https://example.test/x64-nullsoft.exe',
          type: 'exe',
          architecture: 'x64',
          sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          source: 'winget',
          installerType: 'nullsoft',
          scope: 'machine',
          locale: '',
          installArgs: '/S',
          appsAndFeaturesEntries: [],
          productCode: '',
          supported: true,
          metadata: {
            scope: 'machine',
            locale: '',
            installerType: 'nullsoft',
          },
          compatible: true,
          code: null,
          reason: 'Source declares machine scope',
          sourceArchitecture: 'x64',
        },
      },
    ],
    sourceIssue: [],
    release: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        version: '1.0.0',
        uri: 'https://example.test/x64-nullsoft.exe',
        type: 'exe',
        architecture: 'x64',
        sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        source: 'winget',
        installerType: 'nullsoft',
        scope: 'machine',
        locale: '',
        installArgs: '/S',
        appsAndFeaturesEntries: [],
        productCode: '',
        supported: true,
        metadata: {
          scope: 'machine',
          locale: '',
          installerType: 'nullsoft',
        },
        compatible: true,
        code: null,
        reason: 'Source declares machine scope',
        sourceArchitecture: 'x64',
        discoveryKey:
          '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
        checkedAt: '2026-10-09T11:17:00.032Z',
        updatedAt: '2026-10-09T11:17:00.034Z',
      },
    ],
  },
  interruptedSuccess: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {},
        applicationId: 'ebbd5bc6affb44558aebe9503c1605af5a9c60ad51e763ed52e43e87ebdedc8a',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'interrupted',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: '46942720-3378-4acd-b3e6-98ab220b7db9',
        updatedAt: '2026-10-08T11:17:00.018Z',
        startedAt: '2026-10-08T11:17:00.014Z',
        error: 'Service stopped during this job. Inspect artifacts/Intune and explicitly retry.',
      },
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'succeeded',
        createdAt: '2026-10-09T11:17:00.020Z',
        id: '18095006-944f-4876-970c-c6326a99873b',
        updatedAt: '2026-10-09T11:17:00.034Z',
        startedAt: '2026-10-09T11:17:00.024Z',
        finishedAt: '2026-10-09T11:17:00.032Z',
        result: {
          version: '1.0.0',
          uri: 'https://example.test/x64-nullsoft.exe',
          type: 'exe',
          architecture: 'x64',
          sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          source: 'winget',
          installerType: 'nullsoft',
          scope: 'machine',
          locale: '',
          installArgs: '/S',
          appsAndFeaturesEntries: [],
          productCode: '',
          supported: true,
          metadata: {
            scope: 'machine',
            locale: '',
            installerType: 'nullsoft',
          },
          compatible: true,
          code: null,
          reason: 'Source declares machine scope',
          sourceArchitecture: 'x64',
        },
      },
    ],
    sourceIssue: [],
    release: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        version: '1.0.0',
        uri: 'https://example.test/x64-nullsoft.exe',
        type: 'exe',
        architecture: 'x64',
        sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        source: 'winget',
        installerType: 'nullsoft',
        scope: 'machine',
        locale: '',
        installArgs: '/S',
        appsAndFeaturesEntries: [],
        productCode: '',
        supported: true,
        metadata: {
          scope: 'machine',
          locale: '',
          installerType: 'nullsoft',
        },
        compatible: true,
        code: null,
        reason: 'Source declares machine scope',
        sourceArchitecture: 'x64',
        discoveryKey:
          '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
        checkedAt: '2026-10-09T11:17:00.028Z',
        updatedAt: '2026-10-09T11:17:00.030Z',
      },
    ],
  },
  keychange: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {
          installerType: 'nullsoft',
        },
        applicationId: '1cd85c7ba9a7f001297b41cc5617f9c06ccf33f27abf487beb6dd6a3ea38f8a4',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-09T11:17:00.024Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: '995a9c20-efc6-4aac-a2c9-d1d8caaf4322',
        updatedAt: '2026-10-08T11:17:00.020Z',
        startedAt: '2026-10-08T11:17:00.014Z',
        finishedAt: '2026-10-08T11:17:00.018Z',
        error: 'The underlying connection was closed: An unexpected error occurred on a send.',
      },
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[["installerType","nullsoft"]],null,null,null,null,null,null,null]',
          scheduled: true,
        },
        status: 'succeeded',
        createdAt: '2026-10-09T11:17:00.026Z',
        id: '8359785e-2368-499b-998d-7d0c045dcbd5',
        updatedAt: '2026-10-09T11:17:00.040Z',
        startedAt: '2026-10-09T11:17:00.030Z',
        finishedAt: '2026-10-09T11:17:00.038Z',
        result: {
          version: '1.0.0',
          uri: 'https://example.test/x64-nullsoft.exe',
          type: 'exe',
          architecture: 'x64',
          sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          source: 'winget',
          installerType: 'nullsoft',
          scope: 'machine',
          locale: '',
          installArgs: '/S',
          appsAndFeaturesEntries: [],
          productCode: '',
          supported: true,
          metadata: {
            scope: 'machine',
            locale: '',
            installerType: 'nullsoft',
          },
          compatible: true,
          code: null,
          reason: 'Source declares machine scope',
          sourceArchitecture: 'x64',
        },
      },
    ],
    sourceIssue: [],
    release: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        version: '1.0.0',
        uri: 'https://example.test/x64-nullsoft.exe',
        type: 'exe',
        architecture: 'x64',
        sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        source: 'winget',
        installerType: 'nullsoft',
        scope: 'machine',
        locale: '',
        installArgs: '/S',
        appsAndFeaturesEntries: [],
        productCode: '',
        supported: true,
        metadata: {
          scope: 'machine',
          locale: '',
          installerType: 'nullsoft',
        },
        compatible: true,
        code: null,
        reason: 'Source declares machine scope',
        sourceArchitecture: 'x64',
        discoveryKey:
          '["winget",null,"Greenshot.Greenshot","x64",[["installerType","nullsoft"]],null,null,null,null,null,null,null]',
        checkedAt: '2026-10-09T11:17:00.034Z',
        updatedAt: '2026-10-09T11:17:00.036Z',
      },
    ],
  },
  campaign: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {
          installerType: 'wix',
        },
        applicationId: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[["installerType","wix"]],null,null,null,null,null,null,null]',
          campaignId: 'camp-1',
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: '2a13355a-85d3-4670-adfd-f8ba90f479c8',
        updatedAt: '2026-10-08T11:17:00.024Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        startedAt: '2026-10-08T11:17:00.014Z',
        sourceIssueFingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        finishedAt: '2026-10-08T11:17:00.022Z',
        error:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
          manifestVersion: '1.0.0',
          recipeRevision: '4643f338a0dfcce7500cf120c916ecb5dc92acf3372fe06aa1b59710df5569ae',
          variants: [
            {
              version: '1.0.0',
              type: 'exe',
              scope: 'machine',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'nullsoft',
              uri: 'https://example.test/x64-nullsoft.exe',
              metadata: {
                scope: 'machine',
                locale: '',
                installerType: 'nullsoft',
              },
              supported: true,
            },
            {
              version: '1.0.0',
              type: 'msi',
              scope: 'user',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'wix',
              uri: 'https://example.test/x64-wix.exe',
              metadata: {
                scope: 'user',
                locale: '',
                installerType: 'wix',
              },
              supported: true,
            },
          ],
        },
        message:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        firstSeenAt: '2026-10-08T11:17:00.016Z',
        lastCheckedAt: '2026-10-08T11:17:00.016Z',
        updatedAt: '2026-10-08T11:17:00.018Z',
      },
    ],
    release: [],
  },
  managedCampaign: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {
          installerType: 'wix',
        },
        applicationId: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[["installerType","wix"]],null,null,null,null,null,null,null]',
          managedCampaign: true,
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: '31235ecf-7943-4018-aa1d-e18b95934f9a',
        updatedAt: '2026-10-08T11:17:00.024Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        startedAt: '2026-10-08T11:17:00.014Z',
        sourceIssueFingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        finishedAt: '2026-10-08T11:17:00.022Z',
        error:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
          manifestVersion: '1.0.0',
          recipeRevision: '4643f338a0dfcce7500cf120c916ecb5dc92acf3372fe06aa1b59710df5569ae',
          variants: [
            {
              version: '1.0.0',
              type: 'exe',
              scope: 'machine',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'nullsoft',
              uri: 'https://example.test/x64-nullsoft.exe',
              metadata: {
                scope: 'machine',
                locale: '',
                installerType: 'nullsoft',
              },
              supported: true,
            },
            {
              version: '1.0.0',
              type: 'msi',
              scope: 'user',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'wix',
              uri: 'https://example.test/x64-wix.exe',
              metadata: {
                scope: 'user',
                locale: '',
                installerType: 'wix',
              },
              supported: true,
            },
          ],
        },
        message:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        firstSeenAt: '2026-10-08T11:17:00.016Z',
        lastCheckedAt: '2026-10-08T11:17:00.016Z',
        updatedAt: '2026-10-08T11:17:00.018Z',
      },
    ],
    release: [],
  },
  mspBulk: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {
          installerType: 'wix',
        },
        applicationId: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[["installerType","wix"]],null,null,null,null,null,null,null]',
          mspBulkTargetId: 'bulk-target',
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.010Z',
        id: '365e5793-820e-4800-9ff5-e606c4b42b39',
        updatedAt: '2026-10-08T11:17:00.024Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        startedAt: '2026-10-08T11:17:00.014Z',
        sourceIssueFingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        finishedAt: '2026-10-08T11:17:00.022Z',
        error:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
          manifestVersion: '1.0.0',
          recipeRevision: '4643f338a0dfcce7500cf120c916ecb5dc92acf3372fe06aa1b59710df5569ae',
          variants: [
            {
              version: '1.0.0',
              type: 'exe',
              scope: 'machine',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'nullsoft',
              uri: 'https://example.test/x64-nullsoft.exe',
              metadata: {
                scope: 'machine',
                locale: '',
                installerType: 'nullsoft',
              },
              supported: true,
            },
            {
              version: '1.0.0',
              type: 'msi',
              scope: 'user',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'wix',
              uri: 'https://example.test/x64-wix.exe',
              metadata: {
                scope: 'user',
                locale: '',
                installerType: 'wix',
              },
              supported: true,
            },
          ],
        },
        message:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        firstSeenAt: '2026-10-08T11:17:00.016Z',
        lastCheckedAt: '2026-10-08T11:17:00.016Z',
        updatedAt: '2026-10-08T11:17:00.018Z',
      },
    ],
    release: [],
  },
  guided: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {
          installerType: 'wix',
        },
        applicationId: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[["installerType","wix"]],null,null,null,null,null,null,null]',
          guidedId: 'guided-1',
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.012Z',
        id: '77592762-0fd1-4efd-97f4-8a06f3a2bcb6',
        updatedAt: '2026-10-08T11:17:00.026Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        startedAt: '2026-10-08T11:17:00.016Z',
        sourceIssueFingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        finishedAt: '2026-10-08T11:17:00.024Z',
        error:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
          manifestVersion: '1.0.0',
          recipeRevision: '4643f338a0dfcce7500cf120c916ecb5dc92acf3372fe06aa1b59710df5569ae',
          variants: [
            {
              version: '1.0.0',
              type: 'exe',
              scope: 'machine',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'nullsoft',
              uri: 'https://example.test/x64-nullsoft.exe',
              metadata: {
                scope: 'machine',
                locale: '',
                installerType: 'nullsoft',
              },
              supported: true,
            },
            {
              version: '1.0.0',
              type: 'msi',
              scope: 'user',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'wix',
              uri: 'https://example.test/x64-wix.exe',
              metadata: {
                scope: 'user',
                locale: '',
                installerType: 'wix',
              },
              supported: true,
            },
          ],
        },
        message:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        firstSeenAt: '2026-10-08T11:17:00.018Z',
        lastCheckedAt: '2026-10-08T11:17:00.018Z',
        updatedAt: '2026-10-08T11:17:00.020Z',
      },
    ],
    release: [],
  },
  guidedDismissed: {
    tenant: [
      {
        id: 'customer',
        name: 'Customer',
        updatedAt: '2026-10-08T11:17:00.004Z',
      },
    ],
    recipe: [
      {
        id: 'greenshot',
        tenantId: 'customer',
        name: 'Greenshot',
        source: 'winget',
        wingetId: 'Greenshot.Greenshot',
        architecture: 'x64',
        filters: {
          installerType: 'wix',
        },
        applicationId: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
        profileName: 'Default',
        isDefaultProfile: true,
        updatedAt: '2026-10-08T11:17:00.006Z',
      },
    ],
    job: [
      {
        tenantId: 'customer',
        kind: 'discover',
        payload: {
          recipeId: 'greenshot',
          discoveryKey:
            '["winget",null,"Greenshot.Greenshot","x64",[["installerType","wix"]],null,null,null,null,null,null,null]',
          guidedId: 'guided-1',
        },
        status: 'failed',
        createdAt: '2026-10-08T11:17:00.012Z',
        id: '0d8752d4-64c7-4688-9e6b-9526cb9260ce',
        updatedAt: '2026-10-08T11:17:00.032Z',
        code: 'NO_COMPATIBLE_VARIANT',
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        startedAt: '2026-10-08T11:17:00.016Z',
        sourceIssueFingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        finishedAt: '2026-10-08T11:17:00.024Z',
        error:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        dismissedAt: '2026-10-08T11:17:00.030Z',
        dismissedBy: 'op',
      },
    ],
    sourceIssue: [
      {
        id: 'customer:greenshot',
        tenantId: 'customer',
        recipeId: 'greenshot',
        fingerprint: '421f945193a0a22c8e027b36494ccb89019fb7b7ac9e7354ccfe94962f429dac',
        code: 'NO_COMPATIBLE_VARIANT',
        evidence: {
          sourceIdentity: '486ee5ceebcd04bf6a256f735ff7de923c339d2c18fec1491e3eefe78c3992af',
          manifestVersion: '1.0.0',
          recipeRevision: '4643f338a0dfcce7500cf120c916ecb5dc92acf3372fe06aa1b59710df5569ae',
          variants: [
            {
              version: '1.0.0',
              type: 'exe',
              scope: 'machine',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'nullsoft',
              uri: 'https://example.test/x64-nullsoft.exe',
              metadata: {
                scope: 'machine',
                locale: '',
                installerType: 'nullsoft',
              },
              supported: true,
            },
            {
              version: '1.0.0',
              type: 'msi',
              scope: 'user',
              architecture: 'x64',
              sha256: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              installerType: 'wix',
              uri: 'https://example.test/x64-wix.exe',
              metadata: {
                scope: 'user',
                locale: '',
                installerType: 'wix',
              },
              supported: true,
            },
          ],
        },
        message:
          "No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path. A machine EXE is available. Review a switch of this profile's installer family.",
        details: {
          alternatives: [
            {
              key: '8a70c804af46005d0985952aa1ee3987135bb63a51d108b472f8749ea88b389d',
              type: 'exe',
              installerType: 'nullsoft',
              scope: 'machine',
            },
          ],
        },
        firstSeenAt: '2026-10-08T11:17:00.018Z',
        lastCheckedAt: '2026-10-08T11:17:00.018Z',
        updatedAt: '2026-10-08T11:17:00.020Z',
      },
    ],
    release: [],
  },
};
