import type { ConsoleUser, Session, Tenant, AutomationContext } from './contracts.js';
declare global {
  namespace Express {
    interface Request {
      user?: ConsoleUser;
      session?: Session;
      tenant?: Tenant;
      automation?: AutomationContext;
    }
  }
}
export {};
