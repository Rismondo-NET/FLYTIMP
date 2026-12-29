import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { consoleBadgeSource } from './browser-source.js';

const source =
  consoleBadgeSource +
  '\n' +
  ['../public/assignment-controls-ui.js', '../public/msp-ui.js']
    .map((file) => readFileSync(new URL(file, import.meta.url), 'utf8'))
    .join('\n');
class FakeFormData {
  constructor(form) {
    this.form = form;
  }
  get(name) {
    const el = this.form.elements[name];
    return el && !el.disabled ? (el.value ?? null) : null;
  }
}
function context() {
  const c = {
    tenantId: 'lab',
    state: { tenant: { directoryId: 'directory', name: 'Lab' } },
    esc: (v) =>
      String(v ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('"', '&quot;'),
    FormData: FakeFormData,
    URL,
  };
  runInNewContext(source, c);
  return c;
}
const form = (elements) => ({
  elements: Object.fromEntries(
    Object.entries(elements).map(([k, v]) => [k, typeof v === 'object' ? v : { value: String(v) }]),
  ),
});

test('catalogue variants are labelled by the metadata that tells them apart', () => {
  const c = context(),
    msp = (Type, Language, file) => ({
      type: 'msp',
      version: '26.002.21931',
      supported: false,
      uri: `https://ardownload2.adobe.com/pub/adobe/acrobat/win/AcrobatDC/2600221931/${file}`,
      metadata: { Type, Language, Date: '2026-09-01', Size: '1024' },
    });
  const acrobat = [
    msp('Acrobat', 'Multi', 'AcrobatDCx64Upd2600221931.msp'),
    msp('Reader', 'Multi', 'AcroRdrDCx64Upd2600221931.msp'),
    msp('ReaderMUI', 'Multi', 'AcroRdrDCx64Upd2600221931_MUI.msp'),
  ];
  const labels = c.variantLabels(acrobat);
  assert.equal(new Set(labels).size, 3);
  assert.deepEqual(
    [...labels],
    [
      'MSP · 26.002.21931 · Multi · Acrobat',
      'MSP · 26.002.21931 · Multi · Reader',
      'MSP · 26.002.21931 · Multi · ReaderMUI',
    ],
  );
  // Patches are packaged now; only unsupported installer types lead to the custom-source advice.
  assert.doesNotMatch(c.unsupportedVariantsNotice(acrobat), /cannot be packaged on its own/);
  const winget = [
    {
      type: 'exe',
      version: '2.1',
      uri: 'https://example.com/a.exe',
      metadata: { scope: 'machine', locale: '', installerType: 'inno' },
    },
    {
      type: 'exe',
      version: '2.1',
      uri: 'https://example.com/b.exe',
      metadata: { scope: 'machine', locale: '', installerType: 'nullsoft' },
    },
  ];
  assert.deepEqual([...c.variantLabels(winget)], ['EXE · 2.1 · inno', 'EXE · 2.1 · nullsoft']);
  const twins = [
    { type: 'msi', version: '1.0', uri: 'https://example.com/app-en.msi', metadata: {} },
    { type: 'msi', version: '1.0', uri: 'https://example.com/app%20de.msi', metadata: {} },
  ];
  assert.deepEqual(
    [...c.variantLabels(twins)],
    ['MSI · 1.0 · app-en.msi', 'MSI · 1.0 · app de.msi'],
  );
  assert.match(c.unsupportedVariantsNotice([{ type: 'appxbundle' }]), /APPXBUNDLE/);
});

test('a profile run time is only captured when an operator sets one', () => {
  const c = context(),
    base = {
      'installer-policy-enabled': { checked: true },
      'installer-restart': 'basedOnReturnCode',
      'installer-uninstall': { checked: false },
      'installer-codes': '0 success\n1618 retry',
    };
  assert.equal(
    'maxRunTimeMinutes' in
      c.readInstallerPolicy(
        form({ ...base, 'installer-maxrun': { value: '60', dataset: { configured: '' } } }),
      ),
    false,
  );
  assert.equal(
    c.readInstallerPolicy(
      form({ ...base, 'installer-maxrun': { value: '120', dataset: { configured: '' } } }),
    ).maxRunTimeMinutes,
    120,
  );
  assert.equal(
    c.readInstallerPolicy(
      form({ ...base, 'installer-maxrun': { value: '60', dataset: { configured: 'yes' } } }),
    ).maxRunTimeMinutes,
    60,
  );
  assert.equal(
    c.readInstallerPolicy(form({ ...base, 'installer-maxrun': { value: '60', dataset: {} } }), true)
      .maxRunTimeMinutes,
    60,
    'the existing-app editor always states the run time',
  );
  assert.match(
    c.installerPolicyFields({
      ...base,
      restartBehavior: 'force',
      allowAvailableUninstall: false,
      returnCodes: [{ returnCode: 0, type: 'success' }],
      maxRunTimeMinutes: 90,
    }),
    /value="90" data-configured="yes"/,
  );
});

test('Company Portal details and requirements are read into the recipe and only offered for existing apps', () => {
  const c = context(),
    data = { 'portal-description': 'x', 'req-disk': '5', 'apply-app-details': 'on', name: 'Keep' };
  const apply = c.readRecipeAppDetails(
    form({
      'portal-description': '  Notes <b>app</b>  ',
      'portal-information': ' https://contoso.example ',
      'portal-privacy': '',
      'portal-developer': 'Contoso',
      'portal-owner': '',
      'portal-featured': { checked: true },
      'req-disk': '2048',
      'req-memory': '-4',
      'req-processors': '2.4',
      'req-cpu': '',
      'apply-app-details': { checked: true },
    }),
    data,
  );
  assert.equal(apply, true);
  assert.deepEqual([...Object.keys(data)], ['name', 'companyPortal', 'requirements']);
  assert.deepEqual(
    { ...data.companyPortal },
    {
      description: 'Notes <b>app</b>',
      informationUrl: 'https://contoso.example',
      privacyUrl: '',
      developer: 'Contoso',
      owner: '',
      featured: true,
    },
  );
  assert.deepEqual(
    { ...data.requirements },
    {
      minimumFreeDiskSpaceMB: 2048,
      minimumMemoryMB: 0,
      minimumProcessors: 2,
      minimumCpuSpeedMHz: 0,
    },
  );
  const markup = c.recipeAppDetailsFields(
    { name: 'Notes "<x>"', companyPortal: { description: '<script>' } },
    3,
  );
  assert.match(markup, /Also update the 3 existing Intune apps/);
  assert.doesNotMatch(markup, /<script>/);
  assert.doesNotMatch(c.recipeAppDetailsFields({ name: 'New' }, 0), /apply-app-details/);
  assert.equal(c.portalLink('javascript:alert(1)'), '');
  assert.equal(c.portalLink('https://contoso.example/privacy'), 'https://contoso.example/privacy');
});

test('assignment timing and restart controls stay absent unless used', () => {
  const c = context(),
    plain = {
      'control-filter': '',
      'control-priority': 'notConfigured',
      'control-notifications': 'showAll',
    };
  assert.deepEqual(
    {
      ...c.readAssignmentControls(
        form({
          ...plain,
          'control-restart': 'off',
          'control-availability': '0',
          'control-timezone': 'utc',
        }),
      ),
    },
    { filter: null, deliveryOptimizationPriority: 'notConfigured', notifications: 'showAll' },
  );
  const used = c.readAssignmentControls(
    form({
      ...plain,
      'control-restart': 'on',
      'control-grace': '480',
      'control-countdown': '30',
      'control-snooze': '0',
      'control-availability': '3',
      'control-timezone': 'local',
    }),
  );
  assert.deepEqual(
    { ...used.restartGrace },
    { gracePeriodMinutes: 480, countdownMinutes: 30, snoozeMinutes: null },
  );
  assert.equal(used.availabilityDays, 3);
  assert.equal(used.useLocalTime, true);
  const uninstall = c.readAssignmentControls(
    form({
      ...plain,
      'control-restart': { value: 'on', disabled: true },
      'control-availability': { value: '3', disabled: true },
      'control-timezone': { value: 'local', disabled: true },
    }),
  );
  assert.equal(
    'restartGrace' in uninstall || 'availabilityDays' in uninstall || 'useLocalTime' in uninstall,
    false,
    'disabled controls for uninstall intent are not sent',
  );
  const editing = { 'edit-control-filter': 'preserve', 'edit-control-priority': 'preserve' };
  assert.equal(
    'restartGrace' in
      c.readAssignmentControls(
        form({ ...editing, 'edit-control-restart': 'preserve' }),
        'edit-control',
        true,
      ),
    false,
  );
  assert.equal(
    c.readAssignmentControls(
      form({ ...editing, 'edit-control-restart': 'off' }),
      'edit-control',
      true,
    ).restartGrace,
    null,
    'editing can remove restart grace',
  );
  assert.match(
    c.assignmentTimingSummary({
      availabilityDays: 1,
      useLocalTime: true,
      restartGrace: { gracePeriodMinutes: 60 },
    }),
    /available 1 day after assignment · device time zone · restart grace 60 min/,
  );
});
