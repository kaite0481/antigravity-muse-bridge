import {
  AgyCliExecutor,
  validateWorkspacePath,
  buildCleanEnv,
  parseProxyServer,
  detectWindowsSystemProxy,
  killProcessTree,
  parseStreamJsonEvent,
  isAuthErrorText,
  DEFAULT_AGY_PATH,
  DEFAULT_CWD,
  DEFAULT_TIMEOUT_MS,
} from './agy-cli-executor.mjs';
import { MockExecutor } from './mock-executor.mjs';
import { HybridExecutor } from './hybrid-executor.mjs';

/**
 * Factory to create an Antigravity task executor.
 *
 * @param {object} [options]
 * @param {'agy-cli'|'mock'|'hybrid'} [options.type='agy-cli']
 */
export function createExecutor(options = {}) {
  const type = String(options?.type || 'agy-cli').toLowerCase();
  if (type === 'mock') {
    return new MockExecutor(options);
  }
  if (type === 'hybrid' || options?.desktopRelay) {
    return new HybridExecutor(options);
  }
  return new AgyCliExecutor(options);
}

export {
  AgyCliExecutor,
  MockExecutor,
  HybridExecutor,
  validateWorkspacePath,
  buildCleanEnv,
  parseProxyServer,
  detectWindowsSystemProxy,
  killProcessTree,
  parseStreamJsonEvent,
  isAuthErrorText,
  DEFAULT_AGY_PATH,
  DEFAULT_CWD,
  DEFAULT_TIMEOUT_MS,
};
