// Production classic scripts expose their functions on the browser global.
const fixtureUi =
  /** @type {{recipeRunningAppFields: (recipe: any) => string, runningAppSettingsMarkup: (view: any) => string, bindRecipeRunningApp: () => void, bindRunningAppSettings: () => void, bindRunningAppNotice: () => void, updateHealthIssueDrawer: (id: string) => Promise<void>}} */ (
    /** @type {unknown} */ (globalThis)
  );
var tenantId = 'preview';
var page = 'update-health';
var currentUser = { role: 'admin', id: 'preview-admin', name: 'Preview administrator' };
var state = {};
var fixtureRecipe;
var fixtureIssue;
const $ = (selector) => document.querySelector(selector);
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
async function api(path, method = 'GET', body) {
  const response = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || 'Preview request failed');
  return data;
}
const scoped = (path, method, body) => api(path, method, body);
const toast = (message) => {
  $('#fixture-status').textContent = message;
};
const perform = async (fn) => {
  try {
    await fn();
  } catch (error) {
    toast(error.message);
  }
};
function closeModal() {
  $('#modal').close();
}
function modal(html) {
  $('#modal-body').innerHTML = html;
  if (!$('#modal').open) $('#modal').showModal();
}
function render() {
  $('#fixture-content').innerHTML =
    `<section class="panel" id="recipe"><h2>${esc(fixtureRecipe.name)} recipe editor</h2><form id="application-form"><input name="source" type="hidden" value="${esc(fixtureRecipe.source)}"><input name="evergreenName" type="hidden" value="${esc(fixtureRecipe.evergreenName)}"><input name="wingetId" type="hidden" value=""><input name="filters" type="hidden" value="{}"><div class="field-grid"><label>Installation context<select name="installContext"><option value="system">SYSTEM</option><option value="user">Current user</option></select></label><label>Install UI mode<select name="profile-deployMode"><option>Silent</option><option>Auto</option><option>NonInteractive</option><option>Interactive</option></select></label></div>${fixtureUi.recipeRunningAppFields(fixtureRecipe)}<p id="running-app-preview" role="status"></p></form></section>${fixtureUi.runningAppSettingsMarkup(state.runningAppSettings)}`;
  fixtureUi.bindRecipeRunningApp();
  fixtureUi.bindRunningAppSettings();
  fixtureUi.bindRunningAppNotice();
}
document.addEventListener('DOMContentLoaded', () =>
  perform(async () => {
    const data = await api('/fixture-data');
    state = { tenant: data.tenant, runningAppSettings: data.setting };
    fixtureRecipe = data.recipe;
    fixtureIssue = data.issue;
    render();
    $('#fixture-waiting').onclick = () =>
      perform(() => fixtureUi.updateHealthIssueDrawer(fixtureIssue.id));
    if (location.hash === '#waiting') await fixtureUi.updateHealthIssueDrawer(fixtureIssue.id);
  }),
);
