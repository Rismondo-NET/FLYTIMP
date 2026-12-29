import { FakeTransitionGraph, transitionIds } from './version-transitions-fixture.js';
export class IntuneConfigurationGraph extends FakeTransitionGraph {
  constructor() {
    super();
    this.profiles = new Map([
      [
        'esp-a',
        {
          id: 'esp-a',
          displayName: 'Engineering ESP',
          '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
          showInstallationProgress: true,
          version: 1,
          selectedMobileAppIds: [transitionIds.source, 'unrelated'],
        },
      ],
      [
        'esp-b',
        {
          id: 'esp-b',
          displayName: 'Shared ESP',
          '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
          showInstallationProgress: true,
          version: 1,
          selectedMobileAppIds: ['other-app'],
        },
      ],
    ]);
    this.tags = new Map([
      ['0', { id: '0', displayName: 'Default' }],
      ['7', { id: '7', displayName: 'Engineering' }],
    ]);
    this.categories = new Map([
      ['cat-a', { id: 'cat-a', displayName: 'Productivity' }],
      ['cat-b', { id: 'cat-b', displayName: 'Engineering' }],
    ]);
    this.appCategories = new Map([
      [transitionIds.source, ['cat-a']],
      [transitionIds.target, []],
    ]);
    this.configurationWrites = [];
    this.failConfigurationWrite = 0;
    this.onRead = null;
  }
  async request(tenant, path, method = 'GET', body, options = {}) {
    const pathname = new URL(
      path.startsWith('https:') ? path : 'https://graph.microsoft.com/v1.0' + path,
    ).pathname.replace(/^\/(beta|v1.0)/, '');
    let row,
      result,
      handled = true;
    const bits = pathname.split('/').filter(Boolean),
      collection = bits[1];
    if (method !== 'GET' && (collection !== 'mobileApps' || bits[3] === 'categories')) {
      await options.beforeWrite?.();
      await options.afterAssignmentGuard?.();
      options.onDispatch?.();
    }
    if (collection === 'deviceEnrollmentConfigurations') {
      if (method === 'GET')
        result = bits[2] ? this.profiles.get(bits[2]) : { value: [...this.profiles.values()] };
      else if (method === 'PATCH') {
        row = this.profiles.get(bits[2]);
        if (body['@odata.type'] !== row['@odata.type'])
          throw Object.assign(
            Error(
              'Graph 400: ModelValidationFailure - Exception has been thrown by the target of an invocation.',
            ),
            { status: 400 },
          );
        Object.assign(row, body, { version: row.version + 1 });
        result = row;
      } else handled = false;
    } else if (collection === 'roleScopeTags')
      result = bits[2] ? this.tags.get(bits[2]) : { value: [...this.tags.values()] };
    else if (collection === 'mobileAppCategories') {
      if (method === 'POST') {
        result = { id: 'created-' + this.categories.size, ...body };
        this.categories.set(result.id, result);
      } else
        result = bits[2] ? this.categories.get(bits[2]) : { value: [...this.categories.values()] };
    } else if (collection === 'mobileApps' && bits[3] === 'categories') {
      const values = this.appCategories.get(bits[2]) || [];
      if (method === 'GET') result = { value: values.map((v) => this.categories.get(v)) };
      else if (method === 'POST' && bits[4] === '$ref') {
        values.push(body['@odata.id'].split('/').at(-1));
        this.appCategories.set(bits[2], values);
        result = {};
      } else handled = false;
    } else handled = false;
    if (!handled) return super.request(tenant, path, method, body, options);
    if (!result) throw Object.assign(Error('Graph 404: fixture not found'), { status: 404 });
    if (method === 'GET') {
      const copy = structuredClone(result);
      await this.onRead?.(pathname, result);
      return copy;
    }
    this.configurationWrites.push({ path: pathname, method, body: structuredClone(body), options });
    if (this.failConfigurationWrite === this.configurationWrites.length)
      throw Error('Lost response after accepted configuration write');
    return structuredClone(result);
  }
}
