import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const notes = readFileSync(new URL('../docs/RELEASE-0.45.1.md', import.meta.url), 'utf8');

test('0.45.1 notes disclose automatic Intune changes during upgrade and healed retirement', () => {
  assert.doesNotMatch(notes, /Installing this release does not change customer settings or Intune/);
  assert.match(notes, /Report.only[^\n]*unassign[^\n]*reassign/i);
  assert.match(notes, /Repair[^\n]*assignment[^\n]*once/i);
  assert.match(notes, /heal[^\n]*retirement[^\n]*previous version/i);
  assert.doesNotMatch(notes, /This check writes nothing to Intune/);
});

test('0.45.1 notes explain that explicit Retry inheritance can send the saved plan again', () => {
  assert.doesNotMatch(notes, /Retry inheritance\*\* still verifies the same plan/);
  assert.match(notes, /Retry inheritance[^\n]*same plan[^\n]*send[^\n]*again[^\n]*no assignments/i);
});

test('0.45.1 notes include dismissed failures in confirmation healing', () => {
  assert.match(notes, /Dismissed failures are included/);
  assert.match(notes, /unconfirmed[^.]*retain[^.]*dismissal/i);
  assert.doesNotMatch(notes, /Dismissed or deleted jobs stay dismissed or deleted/);
});

test('0.45.1 notes limit refused retry pacing to first assignments', () => {
  assert.match(notes, /Refused first assignments honor their saved retry deadline/);
  assert.match(notes, /Refused first assignments[^\n]*six.hour reconcile/);
  assert.doesNotMatch(notes, /Licence, approval, request and permission failures wait/);
});

test('0.45.1 notes identify the remediation script replacement that requires unassignment', () => {
  assert.match(notes, /replaces the remediation script while the package is unassigned/);
  assert.doesNotMatch(notes, /replaces script bytes while the package is unassigned/);
});

test('0.45.1 notes retain the dated Intune propagation observation', () => {
  assert.match(
    notes,
    /On 2026-10-07, Intune took more than 25 minutes to show an accepted assignment\./,
  );
});
