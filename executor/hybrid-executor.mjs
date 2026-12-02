import crypto from 'node:crypto';
import {
  AgyCliExecutor,
  DEFAULT_CWD,
  validateWorkspacePath,
} from './agy-cli-executor.mjs';

const VALID_BACKENDS = new Set(['auto', 'desktop', 'agy-cli']);

/**
 * HybridExecutor routes reverse Antigravity tasks between:
 * 1. Antigravity Desktop Sidecar Relay (creates real visible Desktop conversations)
 * 2. Local `agy.exe` CLI fallback (works 24/7 even when Desktop GUI is closed)
 *
 * Modes (`executorBackend`):
 * - `'auto'` (default): use Desktop Relay when connected, else fallback to `agy-cli`
 * - `'desktop'`: require Desktop Relay (returns clear enablement hint if offline)
 * - `'agy-cli'`: always use `agy.exe` CLI
 */
export class HybridExecutor {
  constructor(options = {}) {
    this.desktopRelay = options.desktopRelay || null;
    this.cliExecutor =
      options.cliExecutor || new AgyCliExecutor(options);
    this._executorBackend = VALID_BACKENDS.has(options.executorBackend)
      ? options.executorBackend
      : 'auto';
    this.taskOwners = new Map(); // taskId -> 'desktop' | 'agy-cli'
  }

  get executorBackend() {
    return this._executorBackend;
  }

  set executorBackend(val) {
    const normalized = String(val || 'auto').trim().toLowerCase();
    this._executorBackend = VALID_BACKENDS.has(normalized) ? normalized : 'auto';
  }

  // Proxy common mutable settings to underlying CLI executor for live config updates
  get agyPath() {
    return this.cliExecutor.agyPath;
  }
  set agyPath(v) {
    this.cliExecutor.agyPath = v;
  }

  get defaultCwd() {
    return this.cliExecutor.defaultCwd;
  }
  set defaultCwd(v) {
    this.cliExecutor.defaultCwd = v;
  }

  get allowedWorkspaces() {
    return this.cliExecutor.allowedWorkspaces;
  }
  set allowedWorkspaces(v) {
    this.cliExecutor.allowedWorkspaces = v;
  }

  get agyMode() {
    return this.cliExecutor.agyMode;
  }
  set agyMode(v) {
    this.cliExecutor.agyMode = v;
  }

  get agyModel() {
    return this.cliExecutor.agyModel;
  }
  set agyModel(v) {
    this.cliExecutor.agyModel = v;
  }

  get agySkipPermissions() {
    return this.cliExecutor.agySkipPermissions;
  }
  set agySkipPermissions(v) {
    this.cliExecutor.agySkipPermissions = Boolean(v);
  }

  isDesktopConnected() {
    return Boolean(this.desktopRelay && typeof this.desktopRelay.isConnected === 'function' && this.desktopRelay.isConnected());
  }

  getActiveBackend() {
    if (this._executorBackend === 'desktop') return 'desktop';
    if (this._executorBackend === 'agy-cli') return 'agy-cli';
    return this.isDesktopConnected() ? 'desktop' : 'agy-cli';
  }

  async checkHealth() {
    const cliHealth = await this.cliExecutor.checkHealth();
    const desktopConnected = this.isDesktopConnected();
    const activeBackend = this.getActiveBackend();
    return {
      ...cliHealth,
      ok:
        activeBackend === 'desktop'
          ? desktopConnected || cliHealth.ok
          : cliHealth.ok,
      executorBackend: this._executorBackend,
      activeBackend,
      desktopRelayConnected: desktopConnected,
    };
  }

  startTask(options = {}) {
    const taskId = options.taskId || `hyb-${crypto.randomUUID().slice(0, 8)}`;
    const targetCwd = options.cwd || this.defaultCwd || DEFAULT_CWD;
    const validation = validateWorkspacePath(targetCwd, this.allowedWorkspaces);
    if (!validation.ok) {
      return {
        taskId,
        abort: () => false,
        promise: Promise.resolve({
          ok: false,
          status: 'error',
          output: '',
          conversationId: options.conversationId || null,
          exitCode: -1,
          durationMs: 0,
          error: validation.error,
        }),
      };
    }

    const desktopConnected = this.isDesktopConnected();
    const useDesktop =
      this._executorBackend === 'desktop' ||
      (this._executorBackend === 'auto' && desktopConnected);

    if (useDesktop) {
      if (!desktopConnected) {
        return {
          taskId,
          abort: () => false,
          promise: Promise.resolve({
            ok: false,
            status: 'error',
            output: '',
            conversationId: options.conversationId || null,
            exitCode: -1,
            durationMs: 0,
            error:
              'Antigravity 桌面端 Relay 未连接。请在 Antigravity 桌面版打开 sidecar://dashboard 启用 muse-bridge/desktop_relay，或将 reverse.executorBackend 切换为 auto。',
          }),
        };
      }

      const handle = this.desktopRelay.startTask({
        ...options,
        taskId,
        cwd: validation.resolvedPath,
        mode: options.mode || this.agyMode,
        model: options.model || this.agyModel,
      });
      this.taskOwners.set(taskId, 'desktop');
      const wrappedPromise = Promise.resolve(handle.promise).finally(() => {
        this.taskOwners.delete(taskId);
      });
      return {
        taskId,
        backend: 'desktop',
        promise: wrappedPromise,
        abort: () => handle.abort(),
      };
    }

    const handle = this.cliExecutor.startTask({
      ...options,
      taskId,
      cwd: validation.resolvedPath,
    });
    this.taskOwners.set(taskId, 'agy-cli');
    const wrappedPromise = Promise.resolve(handle.promise).finally(() => {
      this.taskOwners.delete(taskId);
    });
    return {
      taskId,
      backend: 'agy-cli',
      promise: wrappedPromise,
      abort: () => handle.abort(),
    };
  }

  abortTask(taskId) {
    const owner = this.taskOwners.get(taskId);
    if (owner === 'desktop' && this.desktopRelay?.abortTask) {
      return Boolean(this.desktopRelay.abortTask(taskId));
    }
    if (owner === 'agy-cli') {
      return Boolean(this.cliExecutor.abortTask(taskId));
    }
    const a = this.desktopRelay?.abortTask ? Boolean(this.desktopRelay.abortTask(taskId)) : false;
    const b = Boolean(this.cliExecutor.abortTask(taskId));
    return a || b;
  }

  abortAll() {
    const a = this.desktopRelay?.abortAll ? Number(this.desktopRelay.abortAll()) : 0;
    const b = Number(this.cliExecutor.abortAll());
    this.taskOwners.clear();
    return a + b;
  }
}
