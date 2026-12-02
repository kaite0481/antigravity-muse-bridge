import { EventEmitter } from 'node:events';
import { LOCK_STATES } from '../shared/protocol.mjs';

export class BridgeError extends Error {
  constructor(message, { code = 'BRIDGE_ERROR', statusCode = 400, details = undefined } = {}) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class StateMachine extends EventEmitter {
  constructor({ initialState = {}, onPersist = null } = {}) {
    super();
    this.lockState = LOCK_STATES.IDLE;
    this.killSwitch = Boolean(initialState.killSwitch);
    this.killSwitchReason = String(initialState.killSwitchReason || '');
    this.onPersist = onPersist;

    this.stats = {
      forwardTasksSent: 0,
      forwardTasksCompleted: 0,
      forwardTasksFailed: 0,
      reverseTasksReceived: 0,
      reverseTasksCompleted: 0,
      reverseTasksFailed: 0,
      echoSuppressed: 0,
      dedupSuppressed: 0,
      wsConnections: 0,
      startedAt: new Date().toISOString(),
    };
  }

  _notify(persist = false) {
    if (persist && typeof this.onPersist === 'function') {
      this.onPersist();
    }
    this.emit('change', this.getSnapshot());
  }

  getSnapshot() {
    return {
      lockState: this.lockState,
      killSwitch: this.killSwitch,
      killSwitchReason: this.killSwitchReason,
      stats: { ...this.stats },
    };
  }

  assertCanStart(direction) {
    if (this.killSwitch) {
      throw new BridgeError(
        `Kill switch is active${this.killSwitchReason ? `: ${this.killSwitchReason}` : ''}. Disable kill switch or call /api/v1/control/reset.`,
        { code: 'KILL_SWITCH_ACTIVE', statusCode: 423 }
      );
    }
    if (this.lockState === LOCK_STATES.ABORTED) {
      throw new BridgeError(
        'Bridge is in ABORTED state. Call /api/v1/control/reset (or /agy reset) before starting new tasks.',
        { code: 'LOCK_ABORTED', statusCode: 409 }
      );
    }
    if (this.lockState !== LOCK_STATES.IDLE) {
      throw new BridgeError(
        `Bridge is currently busy (${this.lockState}); cannot start ${direction} task.`,
        { code: 'BRIDGE_BUSY', statusCode: 409, details: { lockState: this.lockState } }
      );
    }
  }

  acquireForward() {
    this.assertCanStart('forward');
    this.lockState = LOCK_STATES.FORWARD_BUSY;
    this._notify(false);
  }

  releaseForward() {
    if (this.lockState === LOCK_STATES.FORWARD_BUSY) {
      this.lockState = LOCK_STATES.IDLE;
      this._notify(false);
    }
  }

  acquireReverse() {
    this.assertCanStart('reverse');
    this.lockState = LOCK_STATES.REVERSE_BUSY;
    this._notify(false);
  }

  releaseReverse() {
    if (this.lockState === LOCK_STATES.REVERSE_BUSY) {
      this.lockState = LOCK_STATES.IDLE;
      this._notify(false);
    }
  }

  markAborted({ enableKillSwitch = false, reason = '' } = {}) {
    this.lockState = LOCK_STATES.ABORTED;
    if (enableKillSwitch) {
      this.killSwitch = true;
      this.killSwitchReason = reason || 'Aborted with kill switch';
    }
    this._notify(Boolean(enableKillSwitch));
  }

  setKillSwitch(enabled, reason = '') {
    this.killSwitch = Boolean(enabled);
    this.killSwitchReason = this.killSwitch ? String(reason || 'Manual kill switch') : '';
    if (!this.killSwitch && this.lockState === LOCK_STATES.ABORTED) {
      this.lockState = LOCK_STATES.IDLE;
    }
    this._notify(true);
  }

  reset({ keepKillSwitch = false } = {}) {
    this.lockState = LOCK_STATES.IDLE;
    if (!keepKillSwitch) {
      this.killSwitch = false;
      this.killSwitchReason = '';
    }
    this._notify(true);
  }

  bumpStat(key, delta = 1) {
    if (key in this.stats && typeof this.stats[key] === 'number') {
      this.stats[key] += delta;
    }
  }
}
