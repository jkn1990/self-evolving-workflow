import { PanelContextManager, type PanelServerOptions } from './context.js';
import { PanelKbService } from './kb-service.js';
import { PanelSessionService } from './session-service.js';
import { PanelTriageService } from './triage-service.js';

export * from './types.js';
export {
  PanelContextManager,
  openKnowledgeContext,
  normalizeKnowledgeScope,
  resolveSafeProjectPath,
  describeWorkspace,
  type PanelServerOptions,
} from './context.js';
export { PanelKbService } from './kb-service.js';
export { PanelTriageService } from './triage-service.js';
export { PanelSessionService } from './session-service.js';

export interface PanelServices {
  manager: PanelContextManager;
  kb: PanelKbService;
  triage: PanelTriageService;
  sessions: PanelSessionService;
  close: () => Promise<void>;
}

export function createPanelServices(root: string, options: PanelServerOptions = {}): PanelServices {
  const manager = new PanelContextManager(root, options);
  const kb = new PanelKbService(manager);
  const triage = new PanelTriageService(manager);
  const sessions = new PanelSessionService(manager);
  return {
    manager,
    kb,
    triage,
    sessions,
    close: () => manager.close(),
  };
}
