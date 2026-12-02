import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { generateId, sanitizeForLog } from '../shared/protocol.mjs';

export class BridgeLogger extends EventEmitter {
  constructor(logFile, { maxBuffer = 500 } = {}) {
    super();
    this.logFile = logFile;
    this.maxBuffer = maxBuffer;
    this.entries = [];
    this._loadTail();
  }

  _loadTail() {
    if (!this.logFile || !fs.existsSync(this.logFile)) return;
    try {
      const content = fs.readFileSync(this.logFile, 'utf8');
      const lines = content.split(/\r?\n/).filter(Boolean);
      const tail = lines.slice(-this.maxBuffer);
      for (const line of tail) {
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object') {
            this.entries.push(parsed);
          }
        } catch {
          // ignore corrupted line
        }
      }
    } catch {
      // ignore read errors on startup
    }
  }

  log(level, category, message, data = undefined) {
    const entry = {
      id: generateId('log'),
      ts: new Date().toISOString(),
      level: String(level || 'info'),
      category: String(category || 'system'),
      message: String(message || ''),
      ...(data !== undefined ? { data: sanitizeForLog(data) } : {}),
    };

    this.entries.push(entry);
    if (this.entries.length > this.maxBuffer) {
      this.entries.splice(0, this.entries.length - this.maxBuffer);
    }

    if (this.logFile) {
      try {
        fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
        fs.appendFileSync(this.logFile, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch {
        // avoid crashing daemon on disk log failure
      }
    }

    this.emit('log', entry);
    return entry;
  }

  info(category, message, data) {
    return this.log('info', category, message, data);
  }

  warn(category, message, data) {
    return this.log('warn', category, message, data);
  }

  error(category, message, data) {
    return this.log('error', category, message, data);
  }

  debug(category, message, data) {
    return this.log('debug', category, message, data);
  }

  getRecent(limit = 100, { category, level } = {}) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 100));
    let list = this.entries;
    if (category && category !== 'all') {
      list = list.filter((e) => e.category === category || (category === 'error' && e.level === 'error'));
    }
    if (level && level !== 'all') {
      list = list.filter((e) => e.level === level);
    }
    return list.slice(-cap);
  }
}
