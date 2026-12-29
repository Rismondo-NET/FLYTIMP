// Keep row action nodes intact while searching, sorting and paging local records.
const packageListViews = /** @type {Map<string, BrowserLocalView>} */ (new Map());
const packageCompare = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const signatureLabel = (value) =>
  ({
    Valid: 'Signed',
    NotSigned: 'Not signed',
    HashMismatch: 'Signature doesn’t match',
    NotTrusted: 'Not trusted',
    UnknownError: 'Couldn’t check',
    'Not recorded': 'Not recorded',
  })[value] || value;
function packageListView(kind) {
  const key = tenantId + ':' + (state.tenant.directoryId || '') + ':' + kind;
  if (!packageListViews.has(key))
    packageListViews.set(key, {
      query: '',
      filter: 'all',
      status: 'all',
      sort: 'created',
      direction: 'desc',
      page: 1,
      size: 20,
    });
  return packageListViews.get(key);
}
function packageListRecord(record, kind) {
  const recipe =
    state.recipe.find((r) => r.id === record.recipeId) ||
    state.removedRecipe?.find((r) => r.id === record.recipeId) ||
    record.recipe ||
    state.build.find((b) => b.id === record.buildId)?.recipe ||
    {};
  const removed = kind === 'build' ? !!record.artifactsDeletedAt : !!record.deletedAt;
  const status = removed
    ? 'removed'
    : kind === 'build'
      ? 'available'
      : record.configurationStatus && record.configurationStatus !== 'completed'
        ? 'attention'
        : 'published';
  return {
    id: record.id,
    record,
    recipe,
    application: recipe.name || 'Application unavailable',
    profile: recipe.profileName || 'Default',
    publisher: recipe.publisher || '',
    version: (kind === 'build' ? record.release?.version : record.version) || '',
    created: Date.parse(record.createdAt) || null,
    bytes: record.packageBytes ?? null,
    filter:
      kind === 'build'
        ? record.signature || 'Not recorded'
        : record.updatesOnly
          ? 'update'
          : 'install',
    status,
  };
}
function selectPackageRows(rows, view) {
  const terms = view.query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const matched = rows.filter(
    (r) =>
      terms.every((q) =>
        [
          r.application,
          r.profile,
          r.publisher,
          r.version,
          r.record.appId,
          r.id,
          r.recipe.architecture,
        ]
          .join(' ')
          .toLocaleLowerCase()
          .includes(q),
      ) &&
      (view.filter === 'all' || r.filter === view.filter) &&
      (view.status === 'all' || r.status === view.status),
  );
  const value = (r) => (view.sort === 'purpose' ? r.filter : r[view.sort]);
  matched.sort((a, b) => {
    const av = value(a),
      bv = value(b);
    if (av == null || av === '')
      return bv == null || bv === '' ? packageCompare.compare(a.id, b.id) : 1;
    if (bv == null || bv === '') return -1;
    const order =
      typeof av === 'number' && typeof bv === 'number'
        ? av - bv
        : packageCompare.compare(String(av), String(bv));
    return order * (view.direction === 'asc' ? 1 : -1) || packageCompare.compare(a.id, b.id);
  });
  const pages = Math.max(1, Math.ceil(matched.length / view.size)),
    page = Math.max(1, Math.min(view.page, pages));
  return { matched, page, pages, visible: matched.slice((page - 1) * view.size, page * view.size) };
}
function packageBuildRowActions(build, application) {
  const editable = currentUser.role !== 'viewer',
    upload = typeof packageUploadJob === 'function' ? packageUploadJob(build.id) : null,
    published = state.publication.some((p) => p.buildId === build.id && !p.deletedAt),
    primary = !editable
      ? ''
      : build.artifactsDeletedAt
        ? button('Build again', 'build', build.recipeId)
        : upload
          ? button(jobUploadState(upload, build).action || 'Open job', 'upload-recovery', upload.id)
          : published
            ? ''
            : button('Upload to Intune', 'publish', build.id);
  const actions =
    (build.artifactsDeletedAt || !editable
      ? ''
      : `<a href="/api/tenants/${esc(tenantId)}/builds/${esc(build.id)}/download">Download</a>`) +
    button('Readiness & evidence', 'readiness', build.id) +
    (!build.artifactsDeletedAt && editable
      ? button(build.pinned ? 'Unpin' : 'Pin for recovery', 'build-pin', build.id) +
        button('Delete local files', 'build-delete', build.id)
      : '');
  return primary + consoleRowMenu('build-menu-' + build.id, application, actions);
}
function packageListMarkup(kind, records) {
  const rows = records.map((r) => packageListRecord(r, kind)),
    view = packageListView(kind),
    isBuild = kind === 'build',
    pager = 'package-pager-' + kind;
  const options = (values) =>
    values.map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join('');
  const filters = isBuild
    ? [
        ['all', 'All publisher checks'],
        ...[...new Set(rows.map((r) => r.filter))]
          .sort(packageCompare.compare)
          .map((v) => [v, signatureLabel(v)]),
      ]
    : [
        ['all', 'All purposes'],
        ['install', 'Install / Company Portal'],
        ['update', 'Update only'],
      ];
  const heading = (key, label) =>
    `<th scope="col" data-sort-column="${key}" aria-sort="none"><button type="button" data-package-sort="${key}">${label}<span aria-hidden="true" class="sort-indicator">↕</span></button></th>`;
  return `<section class="panel package-data" data-package-kind="${kind}" data-record-count="${records.length}"><h2 class="visually-hidden">${isBuild ? 'Built packages' : 'Published to Intune'}</h2>
    <div class="panel package-list-toolbar"><label class="package-search">Search ${isBuild ? 'packages' : 'publications'}<input type="search" data-package-search placeholder="Application, version or ID" value="${esc(view.query)}"></label><label>${isBuild ? 'Publisher check' : 'Purpose'}<select data-package-filter>${options(filters)}</select></label><label>${isBuild ? 'Files' : 'Publication status'}<select data-package-status>${options(
      isBuild
        ? [
            ['all', 'All files'],
            ['available', 'Available'],
            ['removed', 'Removed'],
          ]
        : [
            ['all', 'All statuses'],
            ['published', 'Published'],
            ['attention', 'Needs attention'],
            ['removed', 'Removed'],
          ],
    )}</select></label><label class="package-history-filter"><input type="checkbox" data-package-include-removed ${showRemovedPackages ? 'checked' : ''}>Include removed packages and publications</label><button type="button" data-package-clear>Clear filters</button></div>
    <div class="package-context"><p class="package-assignment-note muted">“Not checked” means there is no confirmed assignment status. Assignments alone do not confirm installation.${isBuild ? '' : ' Find device results under Install summary.'}</p>${assignmentStatusToolbar()}</div>
    <div class="library-surface package-results"><div class="table-wrap" aria-label="${isBuild ? 'Built packages' : 'Intune publications'}"><table class="package-data-table"><caption class="visually-hidden">${isBuild ? 'Built packages' : 'Intune publications'}</caption><thead><tr>${heading('application', 'Application')}${heading('version', 'Version')}${heading(isBuild ? 'bytes' : 'purpose', isBuild ? 'Size' : 'Purpose')}${heading('created', isBuild ? 'Built' : 'Published')}${heading(isBuild ? 'filter' : 'status', isBuild ? 'Publisher check' : 'Status')}<th scope="col" class="package-actions-heading">Actions</th></tr></thead><tbody>${rows.map((r) => `<tr data-package-row="${esc(r.id)}"${isBuild ? ' class="package-build-row"' : ''}><td><div class="package-identity">${icon({ ...r.recipe, id: r.record.recipeId })}<div>${isBuild ? `<button type="button" class="link-button" data-action="build-detail" data-id="${esc(r.id)}" aria-label="View package details for ${esc([r.application, r.version].filter(Boolean).join(' '))}">${esc(r.application)}</button>` : `<strong>${esc(r.application)}</strong>`}<small>${esc([r.publisher, r.profile].filter(Boolean).join(' · '))}</small>${packagePublicationIndicator(r.record, isBuild)}</div></div></td><td class="package-version">${esc(r.version) || 'Not recorded'}${isBuild ? `<small>${esc([r.record.release?.type?.toUpperCase(), r.record.release?.architecture].filter(Boolean).join(' · '))}</small>` : ''}</td><td>${isBuild ? (r.bytes == null ? 'Not recorded' : (r.bytes / 1048576).toFixed(1) + ' MB') : `<span class="package-purpose ${r.filter}">${r.filter === 'update' ? 'Update only' : 'Install'}</span>`}</td><td class="package-date">${r.created ? esc(date(r.record.createdAt)) : 'Not recorded'}</td><td>${isBuild ? `${badge(r.filter, signatureLabel(r.filter))}${r.status === 'removed' ? `<small>Files removed ${esc(date(r.record.artifactsDeletedAt))}</small>` : ''}` : `<span class="publication-state ${r.status}">${{ published: 'Published', attention: 'Needs attention', removed: 'Removed' }[r.status]}</span>`}</td><td><div class="${isBuild ? 'package-build-actions' : 'actions'}">${isBuild ? packageBuildRowActions(r.record, r.application) : publicationActions(r.record) + `<button type="button" data-package-reference="${esc(r.id)}">Publication details</button>`}</div></td></tr>`).join('')}</tbody></table></div>
    <div class="package-list-empty" data-package-empty hidden><strong>${records.length ? 'No matching ' + (isBuild ? 'packages' : 'publications') : isBuild ? 'No packages built yet' : 'Nothing published yet'}</strong><p>${records.length ? 'Try a different search or clear the filters.' : isBuild ? 'Configure an application and build its first package.' : 'Publish a built package, then assign it to your groups.'}</p>${records.length ? '<button type="button" data-package-reset>Clear filters</button>' : `<a href="#${isBuild ? 'catalog' : 'builds'}" ${isBuild ? '' : 'data-package-built'}>${isBuild ? 'Open applications' : 'View built packages'}</a>`}</div>
    ${listPager({ id: pager, page: 1, pages: 1, size: view.size, sizes: [10, 20, 25, 50], range: '' })}</div></section>`;
}
function bindPackageLists() {
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-package-kind]')).forEach(
    (panel) => {
      const kind = panel.dataset.packageKind,
        view = packageListView(kind),
        pager = 'package-pager-' + kind,
        data = (kind === 'build' ? state.build : state.publication).map((r) =>
          packageListRecord(r, kind),
        );
      const nodes = new Map(
          [
            .../** @type {NodeListOf<HTMLTableRowElement>} */ (
              panel.querySelectorAll('[data-package-row]')
            ),
          ].map((node) => [node.dataset.packageRow, node]),
        ),
        rows = data.filter((r) => nodes.has(r.id));
      const search = /** @type {HTMLInputElement} */ (panel.querySelector('[data-package-search]')),
        filter = /** @type {HTMLSelectElement} */ (panel.querySelector('[data-package-filter]')),
        status = /** @type {HTMLSelectElement} */ (panel.querySelector('[data-package-status]')),
        size = /** @type {HTMLSelectElement} */ (panel.querySelector('#' + pager + '-size')),
        includeRemoved = /** @type {HTMLInputElement} */ (
          panel.querySelector('[data-package-include-removed]')
        );
      if (![...filter.options].some((o) => o.value === view.filter)) view.filter = 'all';
      filter.value = view.filter;
      status.value = view.status;
      size.value = String(view.size);
      /** @type {NodeListOf<HTMLElement>} */ (
        panel.querySelectorAll('td:last-child .actions>.error-text')
      ).forEach((error) => {
        error.classList.add('package-row-error');
        /** @type {HTMLElement} */ (
          /** @type {HTMLTableRowElement} */ (error.closest('tr')).querySelector(
            '.package-identity>div',
          )
        ).append(error);
      });
      bindAppRowMenus(panel);
      panel.querySelectorAll('.package-build-row').forEach((row) => {
        row.addEventListener('click', (event) => {
          if (
            /** @type {HTMLElement} */ (event.target).closest('button,a') ||
            getSelection()?.toString()
          )
            return;
          /** @type {HTMLButtonElement} */ (
            row.querySelector('[data-action="build-detail"]')
          ).click();
        });
      });
      const draw = () => {
        /** @type {NodeListOf<HTMLElement>} */ (
          panel.querySelectorAll('.row-menu:popover-open')
        ).forEach((menu) => menu.hidePopover());
        const result = selectPackageRows(rows, view);
        view.page = result.page;
        const visible = new Set(result.visible.map((r) => r.id)),
          body = /** @type {HTMLElement} */ (panel.querySelector('tbody'));
        nodes.forEach((node, id) => (node.hidden = !visible.has(id)));
        result.matched.forEach((r) => body.append(nodes.get(r.id)));
        panel.querySelector('#' + pager + '-range').textContent = listRange(
          result.page,
          view.size,
          result.matched.length,
          kind === 'build'
            ? result.matched.length === 1
              ? 'package'
              : 'packages'
            : result.matched.length === 1
              ? 'publication'
              : 'publications',
        );
        /** @type {HTMLElement} */ (panel.querySelector('[data-package-empty]')).hidden =
          !!result.matched.length;
        /** @type {HTMLElement} */ (panel.querySelector('.table-wrap')).hidden =
          !result.matched.length;
        /** @type {HTMLElement} */ (panel.querySelector('#' + pager + '-page')).textContent =
          `Page ${result.page} of ${result.pages}`;
        /** @type {HTMLButtonElement} */ (panel.querySelector('#' + pager + '-prev')).disabled =
          result.page === 1;
        /** @type {HTMLButtonElement} */ (panel.querySelector('#' + pager + '-next')).disabled =
          result.page === result.pages;
        /** @type {HTMLButtonElement} */ (panel.querySelector('[data-package-clear]')).disabled =
          !view.query && view.filter === 'all' && view.status === 'all';
        /** @type {NodeListOf<HTMLTableCellElement>} */ (
          panel.querySelectorAll('[data-sort-column]')
        ).forEach((th) => {
          const active = th.dataset.sortColumn === view.sort;
          th.setAttribute(
            'aria-sort',
            active ? (view.direction === 'asc' ? 'ascending' : 'descending') : 'none',
          );
          /** @type {HTMLElement} */ (th.querySelector('.sort-indicator')).textContent = active
            ? view.direction === 'asc'
              ? '↑'
              : '↓'
            : '↕';
        });
      };
      const reset = () => {
        view.query = '';
        view.filter = 'all';
        view.status = 'all';
        view.page = 1;
        search.value = '';
        filter.value = 'all';
        status.value = 'all';
        draw();
        search.focus();
      };
      search.oninput = () => {
        view.query = search.value;
        view.page = 1;
        draw();
      };
      filter.onchange = () => {
        view.filter = filter.value;
        view.page = 1;
        draw();
      };
      includeRemoved.onchange = () => {
        showRemovedPackages = includeRemoved.checked;
        view.page = 1;
        render();
        /** @type {HTMLElement | null} */ (
          document.querySelector(`[data-package-kind="${kind}"] [data-package-include-removed]`)
        )?.focus();
      };
      status.onchange = () => {
        view.status = status.value;
        view.page = 1;
        if (view.status === 'removed' && !showRemovedPackages) {
          showRemovedPackages = true;
          render();
        } else draw();
      };
      size.onchange = () => {
        view.size = Number(size.value);
        view.page = 1;
        draw();
      };
      /** @type {HTMLButtonElement} */ (panel.querySelector('[data-package-clear]')).onclick =
        reset;
      /** @type {HTMLButtonElement} */ (
        panel.querySelector('[data-package-reset]')
      )?.addEventListener('click', reset);
      /** @type {NodeListOf<HTMLButtonElement>} */ (
        panel.querySelectorAll('[data-package-sort]')
      ).forEach(
        (button) =>
          (button.onclick = () => {
            const sort = button.dataset.packageSort;
            view.direction =
              view.sort === sort && view.direction === 'asc'
                ? 'desc'
                : view.sort === sort
                  ? 'asc'
                  : sort === 'created'
                    ? 'desc'
                    : 'asc';
            view.sort = sort;
            view.page = 1;
            draw();
          }),
      );
      for (const [selector, delta] of [
        ['#' + pager + '-prev', -1],
        ['#' + pager + '-next', 1],
      ])
        /** @type {HTMLElement} */ (panel.querySelector(String(selector))).onclick = () => {
          view.page += Number(delta);
          draw();
          if (/** @type {HTMLButtonElement} */ (panel.querySelector(String(selector))).disabled)
            /** @type {HTMLElement} */ (
              panel.querySelector('#' + pager + (delta === 1 ? '-prev' : '-next'))
            ).focus();
        };
      /** @type {HTMLAnchorElement} */ (
        panel.querySelector('[data-package-built]')
      )?.addEventListener('click', (e) => {
        e.preventDefault();
        /** @type {HTMLElement} */ (document.querySelector('#package-tab-0')).click();
      });
      /** @type {NodeListOf<HTMLButtonElement>} */ (
        panel.querySelectorAll('[data-package-reference]')
      ).forEach(
        (button) =>
          (button.onclick = () => {
            const r = rows.find((r) => r.id === button.dataset.packageReference);
            modal(
              `<h2>${esc(r.application)} ${esc(r.version)}</h2><dl class="package-facts"><div><dt>Customer</dt><dd>${esc(state.tenant.name)}</dd></div><div><dt>Deployment profile</dt><dd>${esc(r.profile)}</dd></div><div><dt>Purpose</dt><dd>${r.filter === 'update' ? 'Update existing installations' : 'Install / Company Portal'}</dd></div><div><dt>Published</dt><dd>${r.created ? esc(date(r.record.createdAt)) : 'Not recorded'}</dd></div></dl><label>Intune app ID<input readonly value="${esc(r.record.appId || 'Not recorded')}"></label><p>Publishing records an application in Intune. Review Install summary for device installation results.</p>${r.record.contentUpdatedAt ? `<p>Package updated ${date(r.record.contentUpdatedAt)} · Intune app ID retained.</p>` : ''}<div class="dialog-footer"><button type="button" class="footer-secondary" id="publication-package">View current package</button><button type="button" id="publication-done">Done</button></div>`,
            );
            $('#publication-done').onclick = closeModal;
            $('#publication-package').onclick = () => showBuildDetails(r.record.buildId);
          }),
      );
      draw();
    },
  );
}
