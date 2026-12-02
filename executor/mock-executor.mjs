import crypto from 'node:crypto';
import {
  DEFAULT_AGY_PATH,
  DEFAULT_CWD,
  DEFAULT_TIMEOUT_MS,
  validateWorkspacePath,
} from './agy-cli-executor.mjs';

export class MockExecutor {
  constructor(options = {}) {
    this.agyPath = options.agyPath || DEFAULT_AGY_PATH;
    this.defaultCwd = options.defaultCwd || DEFAULT_CWD;
    this.allowedWorkspaces =
      Array.isArray(options.allowedWorkspaces) && options.allowedWorkspaces.length > 0
        ? options.allowedWorkspaces
        : [this.defaultCwd];
    this.agyMode = options.agyMode || 'accept-edits';
    this.agyModel = options.agyModel || 'mock-model';
    this.defaultTimeoutMs = Number(options.defaultTimeoutMs || DEFAULT_TIMEOUT_MS);

    this.delayMs = Number(options.delayMs ?? 60);
    this.progressTicks = Number(options.progressTicks ?? 2);
    this.installed = options.installed ?? true;
    this.authenticated = options.authenticated ?? true;
    this.version = options.version || '1.5.18-mock';
    this.simulateAuthRequired = Boolean(options.simulateAuthRequired);
    this.responder = typeof options.responder === 'function' ? options.responder : null;

    this.activeTasks = new Map();
  }

  async checkHealth() {
    if (!this.installed) {
      return {
        ok: false,
        installed: false,
        authenticated: false,
        version: null,
        agyPath: this.agyPath,
        message: 'Mock agy.exe 未安装',
      };
    }
    if (!this.authenticated || this.simulateAuthRequired) {
      return {
        ok: false,
        installed: true,
        authenticated: false,
        version: this.version,
        agyPath: this.agyPath,
        message: `agy.exe 尚未登录，请在终端运行 ${this.agyPath} 完成一次授权登录`,
      };
    }
    return {
      ok: true,
      installed: true,
      authenticated: true,
      version: this.version,
      agyPath: this.agyPath,
      message: `MockExecutor v${this.version} 已就绪`,
    };
  }

  startTask({
    taskId,
    prompt,
    cwd,
    mode,
    model,
    conversationId,
    timeoutMs,
    onProgress,
  } = {}) {
    const effectiveTaskId = taskId || `mock-${crypto.randomUUID().slice(0, 8)}`;
    const startedAt = Date.now();
    const emitProgress = (evt) => {
      if (typeof onProgress === 'function') {
        try {
          onProgress(evt);
        } catch {
          // ignore callback errors
        }
      }
    };

    if (!prompt || !String(prompt).trim()) {
      return {
        taskId: effectiveTaskId,
        abort: () => false,
        promise: Promise.resolve({
          ok: false,
          status: 'error',
          output: '',
          conversationId: conversationId || null,
          exitCode: -1,
          durationMs: 0,
          error: '任务提示词 (prompt) 不能为空',
        }),
      };
    }

    const validation = validateWorkspacePath(
      cwd || this.defaultCwd,
      this.allowedWorkspaces,
    );
    if (!validation.ok) {
      return {
        taskId: effectiveTaskId,
        abort: () => false,
        promise: Promise.resolve({
          ok: false,
          status: 'error',
          output: '',
          conversationId: conversationId || null,
          exitCode: -1,
          durationMs: 0,
          error: validation.error,
        }),
      };
    }

    const effectiveTimeoutMs = Number(timeoutMs || this.defaultTimeoutMs || DEFAULT_TIMEOUT_MS);
    const nextConversationId = conversationId || `mock-conv-${crypto.randomUUID().slice(0, 8)}`;

    let settled = false;
    const timers = new Set();

    const clearAllTimers = () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };

    let resolvePromise;
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      this.activeTasks.delete(effectiveTaskId);
      resolvePromise(res);
    };

    const abort = () => {
      if (settled) return false;
      emitProgress({ type: 'warning', summary: `已中止模拟任务 ${effectiveTaskId}` });
      finish({
        ok: false,
        status: 'aborted',
        output: '',
        conversationId: nextConversationId,
        exitCode: 130,
        durationMs: Date.now() - startedAt,
        error: '任务已被用户中止',
      });
      return true;
    };

    this.activeTasks.set(effectiveTaskId, { abort, startedAt });

    emitProgress({
      type: 'init',
      summary: `MockExecutor 启动任务 (${effectiveTaskId})`,
    });

    if (this.simulateAuthRequired || !this.authenticated) {
      const t = setTimeout(() => {
        finish({
          ok: false,
          status: 'auth_required',
          output: '',
          conversationId: nextConversationId,
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          error: `agy.exe 尚未登录，请在终端运行 ${this.agyPath} 完成一次授权登录`,
        });
      }, Math.min(20, this.delayMs));
      timers.add(t);
      return { taskId: effectiveTaskId, promise, abort };
    }

    if (effectiveTimeoutMs > 0) {
      const timeoutTimer = setTimeout(() => {
        emitProgress({ type: 'warning', summary: '模拟任务执行超时' });
        finish({
          ok: false,
          status: 'timeout',
          output: '',
          conversationId: nextConversationId,
          exitCode: 124,
          durationMs: Date.now() - startedAt,
          error: `任务执行超时 (${effectiveTimeoutMs}ms)`,
        });
      }, effectiveTimeoutMs);
      timers.add(timeoutTimer);
    }

    const totalDelay = Math.max(10, this.delayMs);
    const ticks = Math.max(0, this.progressTicks);
    for (let i = 1; i <= ticks; i += 1) {
      const tickDelay = Math.floor((totalDelay * i) / (ticks + 1));
      const t = setTimeout(() => {
        if (settled) return;
        emitProgress({
          type: i === 1 ? 'tool' : 'status',
          summary: i === 1 ? '正在分析工作区与执行工具' : `执行进度 ${i}/${ticks}`,
        });
      }, tickDelay);
      timers.add(t);
    }

    const doneTimer = setTimeout(async () => {
      if (settled) return;
      try {
        if (this.responder) {
          const custom = await this.responder({
            taskId: effectiveTaskId,
            prompt,
            cwd: validation.resolvedPath,
            mode: mode || this.agyMode,
            model: model || this.agyModel,
            conversationId: nextConversationId,
          });
          if (typeof custom === 'string') {
            emitProgress({ type: 'output', summary: `生成完成 (${custom.length} 字符)` });
            finish({
              ok: true,
              status: 'completed',
              output: custom,
              conversationId: nextConversationId,
              exitCode: 0,
              durationMs: Date.now() - startedAt,
            });
            return;
          }
          if (custom && typeof custom === 'object') {
            finish({
              ok: custom.ok ?? custom.status === 'completed',
              status: custom.status || 'completed',
              output: custom.output ?? '',
              conversationId: custom.conversationId ?? nextConversationId,
              exitCode: custom.exitCode ?? (custom.ok === false ? 1 : 0),
              durationMs: Date.now() - startedAt,
              ...(custom.error ? { error: custom.error } : {}),
            });
            return;
          }
        }

        const output = `[Mock Antigravity] 已在 ${validation.resolvedPath} (mode=${mode || this.agyMode}) 处理任务: ${prompt}`;
        emitProgress({ type: 'output', summary: `生成完成 (${output.length} 字符)` });
        finish({
          ok: true,
          status: 'completed',
          output,
          conversationId: nextConversationId,
          exitCode: 0,
          durationMs: Date.now() - startedAt,
        });
      } catch (err) {
        finish({
          ok: false,
          status: 'error',
          output: '',
          conversationId: nextConversationId,
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }, totalDelay);
    timers.add(doneTimer);

    return {
      taskId: effectiveTaskId,
      promise,
      abort,
    };
  }

  abortTask(taskId) {
    const entry = this.activeTasks.get(taskId);
    if (!entry) return false;
    return entry.abort();
  }

  abortAll() {
    let count = 0;
    for (const entry of [...this.activeTasks.values()]) {
      if (entry.abort()) count += 1;
    }
    return count;
  }
}
