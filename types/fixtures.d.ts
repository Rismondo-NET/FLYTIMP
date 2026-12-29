// Methods assigned only by the isolated lifecycle review tool.
import type { Graph } from '../server/graph.js';
declare module '../test/intune-configuration-fixture.js' {
  interface IntuneConfigurationGraph {
    credentials?: Graph['credentials'];
    groups?: Graph['groups'];
    groupSnapshot?: Graph['groupSnapshot'];
  }
}
export {};
