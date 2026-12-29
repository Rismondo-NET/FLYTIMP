import { assignmentBody } from './domain.js';

const exclusionType = '#microsoft.graph.exclusionGroupAssignmentTarget';
const targetKey = (intent, target) =>
  JSON.stringify([
    intent,
    target?.['@odata.type'],
    (target?.groupId || '').toLowerCase(),
    (target?.deviceAndAppManagementAssignmentFilterId || '').toLowerCase(),
    target?.deviceAndAppManagementAssignmentFilterType || 'none',
  ]);

export const rolloutAssignmentStages = (rollout) => [
  ...(rollout.supersededRings || []),
  ...(rollout.rings || []),
];

// Existing targeting must fit the stages that are currently eligible. This also
// permits reconciliation of a write accepted before its response was lost.
export function assertRolloutAssignmentTargets(
  assignments,
  rings,
  index = 0,
  { requireExclusions = false, supersededAssignments = [] } = {},
) {
  const allowed = new Set(),
    anchor = new Date(0);
  const journal = new Map(
    supersededAssignments
      .filter((row) => row.id)
      .map((row) => [row.id, targetKey(row.intent, row.target)]),
  );
  for (const ring of rings.slice(0, index + 1))
    for (const id of ring.target === 'allDevices' ? [null] : ring.groupIds) {
      const body = assignmentBody(
        id,
        { ...ring, availabilityDays: 0, deadlineDays: 0 },
        false,
        anchor,
      );
      allowed.add(targetKey(body.intent, body.target));
    }
  if (
    assignments.some(
      (a) =>
        a.target?.['@odata.type'] !== exclusionType &&
        !allowed.has(targetKey(a.intent, a.target)) &&
        journal.get(a.id) !== targetKey(a.intent, a.target),
    )
  )
    throw Object.assign(
      Error(
        'Existing Intune assignments reach targets outside the current rollout stage. Review the app assignments in Intune before starting or resuming update rings.',
      ),
      { status: 409 },
    );
  if (requireExclusions) {
    const present = new Set(assignments.map((a) => targetKey(a.intent, a.target))),
      excluded = new Set(rings.flatMap((r) => r.excludeGroupIds || [])),
      intents = new Set(rings.map((r) => r.intent));
    for (const intent of intents)
      for (const groupId of excluded)
        if (!present.has(targetKey(intent, { '@odata.type': exclusionType, groupId })))
          throw Object.assign(
            Error(
              'Configured rollout exclusions are missing or changed in Intune. Review the app assignments before retrying update rings.',
            ),
            { status: 409 },
          );
  }
}

export function rolloutAssignmentBodies(
  rollout,
  index,
  startedAt = rollout.rings[index].assignmentStartedAt,
) {
  const ring = rollout.rings[index],
    anchor = new Date(startedAt),
    excluded = [...new Set(rollout.rings.flatMap((r) => r.excludeGroupIds || []))],
    intents = [...new Set(rollout.rings.map((r) => r.intent))];
  // Exclusions apply across the app. Establish them for every configured intent
  // before any inclusion, with settings that do not depend on a stage's timing.
  return [
    ...intents.flatMap((intent) =>
      excluded.map((id) => assignmentBody(id, { intent, deadlineDays: 0 }, true, anchor)),
    ),
    ...(ring.target === 'allDevices' ? [null] : ring.groupIds).map((id) =>
      assignmentBody(id, ring, false, anchor),
    ),
  ];
}
