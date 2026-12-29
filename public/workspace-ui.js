// Presentation helpers keep the existing forms, handlers and API contracts intact.
const openApplicationSections = new Set();

// Eight destinations. Each groups existing pages as tabs, so every page keeps its own address.
const navigationSections = [
  { key: 'home', group: null, label: 'Overview', pages: [['overview', 'Overview']] },
  {
    key: 'catalogue',
    group: 'Software',
    label: 'Catalogue',
    pages: [
      ['discover', 'Catalogue'],
      ['curated', 'Maintained recipes'],
      ['custom-sources', 'Custom sources'],
    ],
  },
  {
    key: 'applications',
    group: 'Software',
    label: 'Applications',
    pages: [
      ['catalog', 'Applications'],
      ['deployments', 'Intune apps'],
      ['builds', 'Packages & jobs'],
      ['recovery', 'Retention & cleanup', null, 'catalog/retention'],
    ],
  },
  {
    key: 'rollouts',
    group: 'Operations',
    label: 'Update rings',
    pages: [
      ['rings', 'Update rings'],
      ['health-gates', 'Health gates'],
      ['update-health', 'Update health'],
      ['transitions', 'Version transitions'],
    ],
  },
  {
    key: 'reports',
    group: 'Operations',
    label: 'Devices & reports',
    pages: [
      ['reporting', 'App reports'],
      ['device-lookup', 'Device lookup', null, 'reporting/device-lookup'],
      ['software', 'Installed software'],
      ['customer-reports', 'Customer reports'],
      ['risk', 'Risk insight', null, 'reporting/risk'],
    ],
  },
  {
    key: 'customers',
    group: 'Administration',
    label: 'Customers',
    pages: [
      ['customers', 'Customers'],
      ['msp', 'All customers'],
      [
        'msp-fleet',
        'Fleet boards',
        () => typeof canViewMspFleet === 'function' && canViewMspFleet(),
        'customers/fleet',
      ],
      ['appsets', 'App sets & campaigns', () => isMsp(), 'customers/app-sets'],
      ['binding-readiness', 'Binding readiness', () => isMsp(), 'customers/binding-readiness'],
      ['onboarding', 'Onboarding', () => currentUser.role === 'admin', 'customers/onboarding'],
      ['notification-hub', 'Notification hub', () => isMsp(), 'customers/notification-hub'],
      ['operators', 'Operators', () => currentUser.role === 'admin'],
    ],
  },
  {
    key: 'automation',
    group: 'Administration',
    label: 'Automation',
    pages: [
      ['notifications', 'Notifications'],
      ['intune-configuration', 'Intune settings'],
      ['vm-validation', 'Test machines'],
      [
        'automation-api',
        'API access & reviews',
        () => ['admin', 'operator'].includes(currentUser.role),
      ],
    ],
  },
  {
    key: 'settings',
    group: 'Administration',
    label: 'Settings',
    pages: [
      ['settings', 'Workspace settings'],
      ['https', 'HTTPS', () => currentUser.role === 'admin'],
      [
        'storage-retention',
        'Storage & maintenance',
        () => currentUser.role === 'admin',
        'settings/storage',
      ],
      ['setup', 'Setup guide', () => currentUser.role === 'admin'],
      ['platform-updates', 'Platform updates', () => currentUser.role === 'admin'],
    ],
  },
];
const sectionPages = (section) => section.pages.filter(([, , visible]) => !visible || visible());
function workspacePageKey(current) {
  if (String(current).startsWith('application/')) return 'catalog';
  return current === 'cleanup-history' ? 'recovery' : current;
}
function workspaceSection(current = page) {
  const key = workspacePageKey(current);
  return (
    navigationSections.find((section) => section.pages.some(([pageKey]) => pageKey === key)) ||
    navigationSections[0]
  );
}
function navigationIcon(key) {
  return `<svg class="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#nav-icon-${key}"></use></svg>`;
}

function workspaceMenu(active) {
  const groups = new Map();
  for (const section of navigationSections) {
    const first = sectionPages(section)[0];
    if (!first) continue;
    const { key, group, label } = section;
    const current = section === active ? ' class="active" aria-current="page"' : '';
    const total =
      key === 'home' && attentionData.scope === tenantId
        ? attentionData.summary.critical + attentionData.summary.warning
        : 0;
    const count = total
      ? `<span class="nav-count" aria-label="${esc(consoleCount(total, 'item needs attention', 'items need attention'))}">${esc(total)}</span>`
      : '';
    const link = `<a href="#${first[3] || first[0]}" data-section="${key}"${current}>${navigationIcon(key)}<span class="nav-label">${esc(label)}</span>${count}</a>`;
    groups.set(group, (groups.get(group) || '') + link);
  }
  return [...groups]
    .map(([group, links]) =>
      group
        ? `<div class="nav-group" role="group" aria-label="${group}"><span class="nav-heading" aria-hidden="true">${group}</span>${links}</div>`
        : links,
    )
    .join('');
}
function workspaceNavigation() {
  const active = workspaceSection();
  $('nav[aria-label="Main navigation"]').innerHTML = workspaceMenu(active);
  const pages = sectionPages(active),
    main = $('#main'),
    pageName = $('#workspace-page-name');
  const allCustomers = showsAllCustomers();
  drawCustomerPicker();
  // Application pages sit under Applications: Customer / Applications / App.
  const parent = /** @type {HTMLAnchorElement | null} */ (
      document.querySelector('#workspace-page-parent')
    ),
    parentPage = String(page).startsWith('application/') ? ['catalog', 'Applications'] : null;
  if (parent) {
    parent.hidden = !parentPage;
    parent.href = parentPage ? '#' + parentPage[0] : '';
    parent.textContent = parentPage ? parentPage[1] : '';
    document
      .querySelector('.workspace-breadcrumb .parent-divider')
      ?.toggleAttribute('hidden', !parentPage);
  }
  if (pageName)
    pageName.textContent = allCustomers
      ? 'Attention across customers'
      : pages.find(([key]) => key === page)?.[1] || main.querySelector('h1')?.textContent || '';
  if (
    pages.length > 1 &&
    !String(page).startsWith('application/') &&
    !(/** @type {HTMLElement} */ (main.querySelector(':scope > .section-tabs')))
  ) {
    const tabs = document.createElement('nav');
    tabs.className = 'section-tabs';
    tabs.setAttribute('aria-label', active.label + ' pages');
    for (const [key, label, , path] of pages) {
      const link = document.createElement('a');
      link.href = '#' + (path || key);
      link.textContent = label;
      if (key === workspacePageKey(page)) link.setAttribute('aria-current', 'page');
      tabs.append(link);
    }
    main.prepend(tabs);
  }
}
function customerRetentionTabs() {
  return `<nav class="package-tabs retention-tabs" aria-label="Retention & cleanup sections">${[
    ['catalog/retention', 'Policies & recovery', 'recovery'],
    ['catalog/cleanup-history', 'Cleanup history', 'cleanup-history'],
  ]
    .map(
      ([path, label, view]) =>
        `<a href="#${path}"${page === view ? ' aria-current="page"' : ''}>${label}</a>`,
    )
    .join('')}</nav>`;
}

function enhanceWorkspace() {
  workspaceNavigation();
  if (page === 'recovery' || page === 'cleanup-history')
    $('#main .page-title')?.insertAdjacentHTML('afterend', customerRetentionTabs());
  packageWorkspace();
  bindApplicationLibrary();
  bindWorkspaceStatus();
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-app-section]')).forEach(
    (details) => {
      const key = tenantId + ':' + details.dataset.appSection;
      /** @type {HTMLDetailsElement} */ (details).open = openApplicationSections.has(key);
      details.addEventListener('toggle', () => {
        if (/** @type {HTMLDetailsElement} */ (details).open) openApplicationSections.add(key);
        else openApplicationSections.delete(key);
      });
    },
  );
}

function applicationBuildNextSteps(recipeId) {
  const policy = recipeId ? policyFor(recipeId) : null;
  let deploymentStep = '<li>Deploy to Intune</li>',
    summary = 'Nothing reaches Intune until you deploy';
  if (policy?.paused) {
    deploymentStep = '';
    summary =
      'The saved policy (' +
      policy.label +
      ') is paused. Nothing is uploaded automatically until it is resumed.';
  } else if (policy && policyPublishesAutomatically(policy)) {
    deploymentStep = '';
    summary =
      'A successful build becomes eligible for upload to Intune at the next source check. Assignments follow the saved policy (' +
      policy.label +
      ').';
  }
  return `<section class="application-next-steps"><h3>What happens next</h3><ol><li>Save the application</li><li>Build the package</li>${deploymentStep}</ol><p class="muted">${esc(summary)}</p></section>`;
}

// Move the real input nodes into steps: values and existing listeners survive.
function applicationWizard({
  build = false,
  editing = false,
  buildInputs = /** @type {(() => string) | null} */ (null),
  recipeId = '',
  returnOnCancel = false,
} = {}) {
  const form = $('#application-form'),
    fields = $('#recipe-fields');
  if (!form || /** @type {HTMLElement} */ (fields.querySelector('.wizard-panel'))) return;
  $('#modal').classList.add('application-dialog');
  $('#application-steps')?.remove();
  form.wizardController?.abort();
  const controller = new AbortController();
  form.wizardController = controller;
  const labels = ['General information', 'Installation', 'Customization', 'Dependencies', 'Review'];
  const tabs = document.createElement('div');
  tabs.id = 'application-steps';
  tabs.className = 'wizard-steps';
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Application configuration');
  const panels = labels.map((label, i) => {
    const panel = document.createElement('section');
    panel.className = 'wizard-panel';
    panel.id = `application-step-${i}`;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', `application-tab-${i}`);
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.id = `application-tab-${i}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    tab.textContent = editing ? label : `${i + 1}. ${label}`;
    tab.onclick = () => show(i);
    tab.onkeydown = (event) => {
      const next =
        event.key === 'ArrowRight'
          ? (i + 1) % labels.length
          : event.key === 'ArrowLeft'
            ? (i + labels.length - 1) % labels.length
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? labels.length - 1
                : null;
      if (next !== null) {
        event.preventDefault();
        show(next);
        if (step === next) /** @type {HTMLElement} */ (tabs.children[next]).focus();
      }
    };
    tabs.append(tab);
    return panel;
  });
  const general = new Set([
    'profileName',
    'mspProfileName',
    'name',
    'publisher',
    'source',
    'evergreenName',
    'wingetId',
    'architecture',
    'signerPattern',
    'signerIssuer',
    'filters',
    'allowedHosts',
    'downloadPolicy',
    'requireSignature',
  ]);
  const sourceFields = new Set([
    'source',
    'evergreenName',
    'wingetId',
    'signerPattern',
    'signerIssuer',
    'filters',
    'allowedHosts',
    'downloadPolicy',
    'requireSignature',
  ]);
  const customization = new Set(['iconSource', 'iconUrl', 'removeIcon']);
  const grids = panels.slice(0, 3).map((panel) => {
    const grid = document.createElement('div');
    grid.className = 'field-grid';
    panel.append(grid);
    return grid;
  });
  const fieldGroup = (label, grid) => {
    const group = document.createElement('fieldset');
    group.className = 'wizard-field-group';
    const legend = document.createElement('legend');
    legend.textContent = label;
    group.append(legend, grid);
    return group;
  };
  const identity = fieldGroup('Application identity', grids[0]);
  const sourceGrid = document.createElement('div');
  sourceGrid.className = 'field-grid';
  const sourceGroup = fieldGroup('Installer source and verification', sourceGrid);
  panels[0].append(identity, sourceGroup);
  panels[2].append(fieldGroup('Application icon', grids[2]));
  for (const child of [...fields.children]) {
    if (child.matches('.field-grid')) {
      for (const field of [...child.children]) {
        const input = /** @type {HTMLElement} */ (field.querySelector('input,select,textarea'));
        const name = /** @type {HTMLInputElement} */ (input)?.name;
        const grid = sourceFields.has(name)
          ? sourceGrid
          : grids[
              general.has(name) ? 0 : customization.has(name) || input?.id === 'icon-file' ? 2 : 1
            ];
        grid.append(field);
      }
    } else if (
      child.matches('label') &&
      general.has(/** @type {HTMLInputElement} */ (child.querySelector('[name]'))?.name)
    )
      grids[0].prepend(child);
    else if (
      child.matches('details') &&
      /** @type {HTMLElement} */ (
        child.querySelector('[name="manualUrl"],[name="githubRepository"]')
      )
    )
      sourceGroup.append(child);
    else if (child.matches('[data-recipe-context]')) identity.append(child);
    else if (child.matches('[data-recipe-dependencies], [data-library-mappings]'))
      panels[3].append(child);
    else if (child.matches('[data-installer-settings]')) panels[1].append(child);
    else if (
      child.matches('details') &&
      /** @type {HTMLElement} */ (
        child.querySelector(
          '[name=installerArchitecture],[name=runningAppEnabled],[name=restartBehavior],[name=updaterControl]',
        )
      )
    )
      panels[1].append(child);
    else panels[2].append(child);
  }
  if (!grids[1].children.length) grids[1].remove();
  fields.replaceChildren(...panels);
  form.prepend(tabs);
  const footer = /** @type {HTMLElement} */ (form.querySelector('.dialog-footer'));
  footer.classList.add('wizard-footer');
  footer.innerHTML = editing
    ? '<button class="primary" type="submit" value="save">Save changes</button>' +
      (build ? '<button type="submit" value="build" hidden>Save and build</button>' : '')
    : build
      ? '<button type="submit" value="save">Save only</button><button class="primary" type="submit" value="build">Save and build</button>'
      : '<button class="primary" type="submit" value="save">Save application</button>';
  const save = /** @type {HTMLButtonElement} */ (footer.querySelector('button'));
  const buildButton = /** @type {HTMLButtonElement} */ (footer.querySelector('[value="build"]'));
  save.disabled = currentUser.role === 'viewer';
  if (buildButton) buildButton.disabled = currentUser.role === 'viewer';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  cancel.onclick = returnOnCancel ? dismissModal : closeModal;
  const previous = document.createElement('button');
  previous.type = 'button';
  previous.textContent = 'Previous';
  const next = document.createElement('button');
  next.type = 'button';
  next.textContent = 'Next';
  next.className = 'primary';
  if (editing) footer.prepend(cancel);
  else footer.prepend(cancel, previous, next);
  let step = 0;
  let initialBuildInputs;
  const updateSaveActions = () => {
    if (!editing || !buildButton || !buildInputs) return;
    try {
      buildButton.hidden = initialBuildInputs === buildInputs();
    } catch {
      buildButton.hidden = true;
    }
  };
  const invalidField = (panel) =>
    [
      .../** @type {NodeListOf<HTMLElement>} */ (panel.querySelectorAll('input,select,textarea')),
    ].find(
      (input) => !(/** @type {HTMLButtonElement} */ (input).disabled) && input.matches(':invalid'),
    );
  const reveal = (input) => {
    const panel = /** @type {HTMLElement} */ (input.closest('.wizard-panel'));
    if (panel) show(panels.indexOf(panel));
    for (let parent = input.parentElement; parent && parent !== form; parent = parent.parentElement)
      if (parent.tagName === 'DETAILS') parent.open = true;
    input.focus();
    input.reportValidity();
  };
  function show(index) {
    if (index === panels.length - 1) {
      const invalid = invalidField(form);
      if (invalid) {
        reveal(invalid);
        return;
      }
    }
    step = index;
    panels.forEach((panel, i) => (panel.hidden = i !== step));
    [...tabs.children].forEach((tab, i) => {
      tab.setAttribute('aria-selected', String(i === step));
      /** @type {HTMLElement} */ (tab).tabIndex = i === step ? 0 : -1;
    });
    previous.hidden = step === 0;
    next.hidden = step === 4;
    save.hidden = !editing && step !== 4;
    if (buildButton && !editing) buildButton.hidden = step !== 4;
    if (editing) updateSaveActions();
    if (step === 4) {
      const data = new FormData(form);
      panels[4].innerHTML =
        '<h3>Review application</h3><dl class="review-list">' +
        [
          ['Application', data.get('name')],
          ['Publisher', data.get('publisher')],
          ['Profile', data.get('profileName') || data.get('mspProfileName')],
          [
            'Source',
            {
              evergreen: 'Evergreen',
              winget: 'WinGet',
              github: 'GitHub Releases',
              manual: 'Manual',
              custom: 'Custom',
            }[data.get('source')] || data.get('source'),
          ],
          ['Architecture', data.get('architecture')],
          [
            'Installation context',
            data.get('installContext') === 'user' ? 'Current user' : 'All users (SYSTEM)',
          ],
          ['Install arguments', data.get('installArgs') || 'Catalogue / installer defaults'],
          [
            'EXE removal',
            {
              automatic: 'Automatic registered application',
              installer: 'Packaged installer',
              executable: 'Installed executable',
              registry: 'Quiet registry entry',
            }[data.get('uninstallMode')] || 'Saved command',
          ],
          ['Publisher signature', data.has('requireSignature') ? 'Required' : 'Not required'],
          ['Vendor updates', updaterSummary(form)],
          ['Dependencies', recipeDependencySummary(form)],
        ]
          .map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`)
          .join('') +
        '</dl>' +
        applicationBuildNextSteps(recipeId);
    }
  }
  previous.onclick = () => show(step - 1);
  next.onclick = () => {
    const invalid = invalidField(panels[step]);
    if (invalid) reveal(invalid);
    else show(step + 1);
  };
  form.noValidate = true;
  form.addEventListener(
    'submit',
    (event) => {
      const invalid = invalidField(form);
      if (invalid || (!editing && step !== 4)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (invalid) reveal(invalid);
        else show(4);
      }
    },
    { capture: true, signal: controller.signal },
  );
  const source = form.elements.source;
  const updateSource = () => {
    for (const [name, value] of [
      ['evergreenName', 'evergreen'],
      ['wingetId', 'winget'],
    ])
      /** @type {HTMLElement} */ (form.elements[name].closest('label')).hidden =
        source.value !== value;
    const manual = /** @type {HTMLDetailsElement} */ (form.elements.manualUrl.closest('details'));
    manual.hidden = source.value !== 'manual';
    manual.open = source.value === 'manual';
  };
  source.addEventListener('change', updateSource);
  updateSource();
  bindGithubRecipeFields(form);
  if (editing && buildInputs) {
    initialBuildInputs = buildInputs();
    form.addEventListener('input', updateSaveActions, { signal: controller.signal });
    form.addEventListener('change', updateSaveActions, { signal: controller.signal });
    form.addEventListener('click', () => queueMicrotask(updateSaveActions), {
      signal: controller.signal,
    });
  }
  show(0);
  finishModal();
}

function deploymentActiveTab() {
  const selected = $('#modal-body [role="tab"][aria-selected="true"]');
  return Number(selected?.id.match(/^deployment-tab-(\d)$/)?.[1]) || 0;
}
function deploymentWorkspace(activeTab = 0) {
  const body = $('#modal-body'),
    properties = $('#deployment-properties');
  if (!properties) return;
  const assignments = /** @type {HTMLElement} */ (body.querySelector('.assignment-rows'));
  const assignmentHeading = /** @type {HTMLElement} */ (body.querySelector('.panel-title'));
  const assignmentDescription = assignmentHeading.nextElementSibling;
  const advanced = [...body.children].filter((node) => node.matches('details, #deployment-link'));
  const tabs = document.createElement('div');
  tabs.className = 'wizard-steps';
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Deployment configuration');
  const panelNodes = [
    [properties],
    [assignmentHeading, assignmentDescription, assignments],
    advanced,
  ];
  const panels = panelNodes.map((nodes, i) => {
    const panel = document.createElement('section');
    panel.id = `deployment-panel-${i}`;
    panel.className = 'deployment-panel';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', `deployment-tab-${i}`);
    panel.append(...nodes);
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.id = `deployment-tab-${i}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    tab.textContent = ['General information', 'Assignments', 'Advanced'][i];
    tab.onclick = () => select(i);
    tab.onkeydown = (event) => {
      const target =
        event.key === 'ArrowRight'
          ? (i + 1) % 3
          : event.key === 'ArrowLeft'
            ? (i + 2) % 3
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? 2
                : null;
      if (target !== null) {
        event.preventDefault();
        select(target);
        /** @type {HTMLElement} */ (tabs.children[target]).focus();
      }
    };
    tabs.append(tab);
    return panel;
  });
  const detail = /** @type {HTMLDetailsElement} */ (properties.querySelector('details'));
  detail.open = true;
  /** @type {HTMLElement} */ (detail.querySelector('summary')).hidden = true;
  const error = $('#deployment-error');
  const panelBody = document.createElement('div');
  panelBody.className = 'deployment-panel-body';
  error.before(tabs, panelBody);
  panelBody.append(...panels, error);
  $('#modal').classList.add('deployment-dialog');
  function select(index) {
    panelBody.scrollTop = 0;
    panels.forEach((panel, i) => (panel.hidden = i !== index));
    [...tabs.children].forEach((tab, i) => {
      tab.setAttribute('aria-selected', String(i === index));
      /** @type {HTMLElement} */ (tab).tabIndex = i === index ? 0 : -1;
    });
  }
  select(activeTab);
}

// Keep existing action nodes so role checks and action handlers remain intact.
let packageSection = 0;
function publicationMenuItems(items) {
  const details = items.find((item) => item.hasAttribute('data-package-reference'));
  const remove = items.find((item) => item.dataset.action === 'publication-delete');
  if (remove) {
    remove.dataset.menuDestructive = '';
    remove.classList.add('danger');
  }
  return [details, ...items.filter((item) => item !== details && item !== remove), remove].filter(
    Boolean,
  );
}
function packageWorkspace() {
  if (page !== 'builds') return;
  const panels = [
    .../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#main > section.panel')),
  ];
  if (panels.length !== 3) return;
  const tabs = document.createElement('div');
  tabs.className = 'package-tabs';
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Package activity');
  const labels = ['Built packages', 'Published to Intune', 'Job history'];
  const keys = ['packages', 'publications', 'jobs'];
  panels.forEach((panel, index) => {
    panel.classList.add('package-panel');
    panel.id = `package-panel-${index}`;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', `package-tab-${index}`);
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.id = `package-tab-${index}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    tab.innerHTML = `${labels[index]} <span class="tab-count">${index === 2 ? state.job.length : Number(panel.dataset.recordCount ?? /** @type {NodeListOf<HTMLTableRowElement>} */ (panel.querySelectorAll('tbody > tr')).length)}</span>`;
    const open = (next) => {
      setConsoleTab('builds/' + keys[next]);
      select(next);
    };
    tab.onclick = () => open(index);
    tab.onkeydown = (event) => {
      const next =
        event.key === 'ArrowRight'
          ? (index + 1) % 3
          : event.key === 'ArrowLeft'
            ? (index + 2) % 3
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? 2
                : null;
      if (next !== null) {
        event.preventDefault();
        open(next);
        /** @type {HTMLElement} */ (tabs.children[next]).focus();
      }
    };
    tabs.append(tab);
    if (index > 1) return;
    /** @type {NodeListOf<HTMLElement>} */ (
      panel.querySelectorAll('td:last-child > .actions')
    ).forEach((actions) => {
      const secondary = [...actions.children].filter(
        (node) =>
          ![
            'build-detail',
            'publish',
            'upload-recovery',
            'assign-direct',
            'retry-publication-configuration',
          ].includes(/** @type {HTMLElement} */ (node).dataset.action) && node.matches('button,a'),
      );
      /** @type {HTMLElement} */ (actions.querySelector('.primary'))?.classList.replace(
        'primary',
        'row-primary',
      );
      if (!secondary.length) return;
      const name = actions.closest('tr')?.querySelector('strong')?.textContent?.trim();
      appendActionMenu(
        actions,
        name ? `More actions for ${name}` : 'More package actions',
        index === 1
          ? publicationMenuItems(/** @type {HTMLElement[]} */ (secondary))
          : /** @type {HTMLElement[]} */ (secondary),
      );
    });
  });
  panels[0].before(tabs);
  function select(index) {
    packageSection = index;
    /** @type {NodeListOf<HTMLElement>} */ (
      document.querySelectorAll('.row-menu:popover-open')
    ).forEach((menu) => menu.hidePopover());
    panels.forEach((panel, i) => (panel.hidden = i !== index));
    [...tabs.children].forEach((tab, i) => {
      tab.setAttribute('aria-selected', String(i === index));
      /** @type {HTMLElement} */ (tab).tabIndex = i === index ? 0 : -1;
    });
  }
  select(packageSection);
  bindPackageLists();
}
