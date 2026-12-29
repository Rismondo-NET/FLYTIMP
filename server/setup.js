import { existsSync, statfsSync, accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { adminOnly } from './msp.js';
import { firstPasswordPending } from './passwords.js';
import { registrationPermissionGuide } from './permissions.js';
export const setupSteps = [
  'Welcome',
  'Administrator',
  'Platform',
  'Workspace',
  'Branding',
  'Sign-in',
  'Login policy',
  'Review',
];
const optional = /** @type {const} */ (['notifications', 'sign-in', 'backup', 'logo']);
const input = z
  .object({
    revision: z.number().int().nonnegative(),
    action: z.enum(['start', 'select', 'continue', 'skip', 'back', 'later', 'finish']),
    tenantId: z.string().max(100).optional(),
    recoveryAcknowledged: z.boolean().optional(),
  })
  .strict();
const fail = (message) => {
  throw Object.assign(Error(message), { status: 409 });
};
export class Setup {
  constructor(store, root, dataDir, fresh, options = {}) {
    this.store = store;
    this.root = root;
    this.dataDir = dataDir;
    this.options = options;
    if (fresh && !store.get('platformSetup', 'installation'))
      store.put('platformSetup', {
        id: 'installation',
        fresh: true,
        status: 'active',
        step: 0,
        revision: 0,
        tenantId: 'local',
        completed: [],
        skipped: [],
      });
  }
  checks() {
    if (this.options.checks) return this.options.checks();
    let writable = true;
    try {
      accessSync(this.dataDir, constants.W_OK);
    } catch {
      writable = false;
    }
    let free = 0;
    try {
      const s = statfsSync(this.dataDir);
      free = s.bavail * s.bsize;
    } catch {}
    return [
      {
        name: 'Packaging toolkit',
        ready: existsSync(join(this.root, 'runtime', 'PSADT', 'Invoke-AppDeployToolkit.ps1')),
      },
      {
        name: 'Intune content tool',
        ready: existsSync(join(this.root, 'runtime', 'IntuneWinAppUtil.exe')),
      },
      { name: 'Runtime lock', ready: existsSync(join(this.root, 'runtime', 'runtime-lock.json')) },
      { name: 'Data directory writable', ready: writable },
      { name: 'At least 10 GiB free', ready: free >= 10 * 1024 ** 3 },
    ];
  }
  progress() {
    return (
      this.store.get('platformSetup', 'installation') || {
        id: 'installation',
        fresh: false,
        status: 'available',
        step: 0,
        revision: 0,
        tenantId: 'local',
        completed: [],
        skipped: [],
      }
    );
  }
  passwordPending() {
    return !!this.progress().fresh && firstPasswordPending(this.store);
  }
  // Only the recovery administrator can replace the first password and is asked before any later
  // step. Other administrators go on meanwhile; finishing waits for the password.
  currentStep(p, userId) {
    return userId === 'admin' && this.passwordPending() ? Math.min(p.step, 1) : p.step;
  }
  /** @param {string} [userId] */
  status(userId) {
    const p = this.progress(),
      passwordPending = this.passwordPending(),
      tenant = this.store.get('tenant', p.tenantId),
      policy = this.store.get('authPolicy', 'console');
    return {
      ...p,
      step: this.currentStep(p, userId),
      completed: passwordPending ? p.completed.filter((step) => step !== 1) : p.completed,
      permissionGuide: registrationPermissionGuide(),
      steps: setupSteps,
      passwordPending,
      checks: this.checks(),
      httpsConfigured: existsSync(join(this.dataDir, 'private', 'server.json')),
      workspaceName: tenant?.name || 'Choose a workspace',
      connected: tenant?.id === 'local' || tenant?.connectionStatus === 'connected',
      brandingConfigured:
        !!tenant?.settings?.psadtBranding && Object.keys(tenant.settings.psadtBranding).length > 0,
      loginPolicy: policy
        ? {
            mode: policy.mode,
            localEnabled:
              policy.mode === 'single' ? policy.providerId === 'local' : policy.localEnabled,
          }
        : null,
    };
  }
  advance(body, actor) {
    const value = input.parse(body),
      p = this.progress();
    if (value.revision !== p.revision)
      fail('Setup changed in another session. Reload before continuing.');
    const step = this.currentStep(p, actor);
    const tenantId = value.tenantId || p.tenantId;
    if (!this.store.get('tenant', tenantId)) fail('Select an existing workspace.');
    const next = {
      ...p,
      tenantId,
      revision: p.revision + 1,
      completed: [...p.completed],
      skipped: [...p.skipped],
    };
    const required = () => {
      if (this.passwordPending())
        fail('Replace the temporary password for admin before finishing setup.');
      if (this.checks().some((c) => !c.ready))
        fail('Complete the platform checks before finishing setup.');
      if (
        tenantId !== 'local' &&
        this.store.get('tenant', tenantId).connectionStatus !== 'connected'
      )
        fail('Test the selected customer connection before continuing.');
    };
    if (value.action === 'start') {
      next.status = 'active';
      if (p.status === 'completed') next.step = 0;
    } else if (value.action === 'select') {
      if (p.status !== 'active') fail('Start or resume setup first.');
    } else if (value.action === 'later') next.status = 'paused';
    else if (value.action === 'back') next.step = Math.max(0, step - 1);
    else if (value.action === 'finish') {
      if (step !== 7) fail('Review setup before finishing.');
      required();
      next.status = 'completed';
      next.completedAt = new Date(this.store.now()).toISOString();
    } else {
      if (p.status !== 'active') fail('Start or resume setup first.');
      if (value.action === 'skip' && ![3, 4, 5, 6].includes(step)) fail('This step is required.');
      if (value.action === 'skip') {
        if (step === 3) next.tenantId = 'local';
        next.skipped = [...new Set([...p.skipped, step])];
      } else {
        if (step === 1 && actor === 'admin' && this.passwordPending())
          fail('Replace the temporary administrator password first.');
        if (step === 2 && this.checks().some((c) => !c.ready))
          fail('Fix the platform checks before continuing.');
        if (
          step === 3 &&
          tenantId !== 'local' &&
          this.store.get('tenant', tenantId).connectionStatus !== 'connected'
        )
          fail('Test the selected customer connection first.');
        if (
          step === 6 &&
          this.status().loginPolicy?.localEnabled === false &&
          !value.recoveryAcknowledged
        )
          fail('Acknowledge host recovery before continuing with provider-only login.');
        next.completed = [...new Set([...p.completed, step])];
        next.skipped = p.skipped.filter((s) => s !== step);
      }
      next.step = Math.min(7, step + 1);
    }
    this.store.put('platformSetup', next);
    this.store.audit(actor, '', 'platform.setup.' + value.action, {
      step,
      tenantId: next.tenantId,
    });
    return this.status(actor);
  }
  optionalTasks() {
    const preferences = this.store.get('platformSetup', 'optional');
    const done = {
      notifications: !!this.options.notificationsReady?.(),
      'sign-in': this.store.all('authProvider').some((provider) => provider.enabled),
      backup: false,
      logo: !!this.store
        .prepare(
          `SELECT 1 FROM records WHERE kind='tenant' AND (
             ifnull(json_extract(body,'$.settings.psadtBranding.logoBase64'),'')<>'' OR
             ifnull(json_extract(body,'$.settings.psadtBranding.logoDarkBase64'),'')<>'') LIMIT 1`,
        )
        .get(),
    };
    return optional.filter((key) => !done[key] && !preferences?.dismissed?.includes(key));
  }
  dismiss(key, actor) {
    const value = z.enum(optional).parse(key);
    const dismissed = this.store.get('platformSetup', 'optional')?.dismissed || [];
    this.store.put('platformSetup', {
      id: 'optional',
      dismissed: [...new Set([...dismissed, value])],
    });
    this.store.audit(actor, '', 'platform.setup.dismiss', { task: value });
    return this.optionalTasks();
  }
}
export function registerSetup(app, setup) {
  app.get('/api/setup', adminOnly, (req, res) => res.json(setup.status(req.user.id)));
  app.put('/api/setup', adminOnly, (req, res) => res.json(setup.advance(req.body, req.user.id)));
  app.get('/api/setup/optional', adminOnly, (_req, res) => res.json(setup.optionalTasks()));
  app.put('/api/setup/optional', adminOnly, (req, res) =>
    res.json(setup.dismiss(req.body.key, req.user.id)),
  );
}
