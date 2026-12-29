import { revisionHash } from './revision-hash.js';

const review = (message) => {
  throw Object.assign(Error(message), { status: 409, code: 'INSTALL_REQUIREMENTS_REVIEW' });
};

// Compare the Win32 requirement collection independently of detection and of Graph's row order.
export function readWin32Requirements(app) {
  const combined = app.rules;
  const values =
    app.requirementRules ??
    (Array.isArray(combined) && combined.every((rule) => rule?.ruleType === 'detection')
      ? []
      : null);
  if (
    !Array.isArray(values) ||
    (Array.isArray(combined) &&
      combined.filter((rule) => rule?.ruleType === 'requirement').length > values.length)
  )
    review(
      'Intune did not return the full installation requirement rules. Review the application before copying its targeting.',
    );
  return values.map((rule) => {
    const type =
      typeof rule?.['@odata.type'] === 'string' ? rule['@odata.type'].replace(/^#/, '') : '';
    const script =
      typeof rule?.scriptContent === 'string' ? rule.scriptContent.replace(/\s/g, '') : '';
    if (
      ![
        'microsoft.graph.win32LobAppFileSystemRequirement',
        'microsoft.graph.win32LobAppRegistryRequirement',
        'microsoft.graph.win32LobAppPowerShellScriptRequirement',
      ].includes(type) ||
      (type.endsWith('PowerShellScriptRequirement') &&
        (!script || Buffer.from(script, 'base64').toString('base64') !== script))
    )
      review(
        'An installation requirement could not be read in full. Review the application before moving assignments.',
      );
    return {
      ...Object.fromEntries(Object.entries(rule).filter(([key]) => !key.startsWith('@odata.'))),
      '@odata.type': '#' + type,
    };
  });
}
const revision = (entries) => revisionHash([...new Set(entries.map(revisionHash))].sort());

export function installRequirements(source, target) {
  const sourceRules = readWin32Requirements(source),
    targetRules = readWin32Requirements(target);
  const desired = new Map(
    [...targetRules, ...sourceRules].map((rule) => [revisionHash(rule), rule]),
  );
  const requirementRules = [...desired.values()];
  return {
    requirementRules,
    snapshot: {
      source: revision(sourceRules),
      before: revision(targetRules),
      desired: revision(requirementRules),
    },
  };
}

export function checkInstallRequirements(reviewed, current, { allowCopy = false } = {}) {
  if (
    reviewed &&
    (current.source !== reviewed.source ||
      current.desired !== reviewed.desired ||
      (current.before !== reviewed.before && current.before !== reviewed.desired))
  )
    review(
      'Installation requirements changed after review. Review a new plan before moving assignments.',
    );
  if (!allowCopy && current.before !== current.desired)
    review(
      'The destination is missing installation requirements from the source. Review a new plan before moving assignments.',
    );
}
