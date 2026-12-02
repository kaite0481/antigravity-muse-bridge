import { hasBridgePrefix, hashContent } from '../shared/protocol.mjs';

export class EchoRegistry {
  constructor({
    initialHashes = [],
    initialTriggerIds = [],
    maxHashes = 500,
    maxTriggerIds = 1000,
    onPersist = null,
  } = {}) {
    this.maxHashes = maxHashes;
    this.maxTriggerIds = maxTriggerIds;
    this.onPersist = onPersist;

    this.hashes = [];
    this.hashSet = new Set();
    for (const h of initialHashes) {
      if (typeof h === 'string' && h.length > 0 && !this.hashSet.has(h)) {
        this.hashes.push(h);
        this.hashSet.add(h);
      }
    }
    if (this.hashes.length > this.maxHashes) {
      const drop = this.hashes.splice(0, this.hashes.length - this.maxHashes);
      for (const h of drop) this.hashSet.delete(h);
    }

    this.seenTriggerIds = [];
    this.seenTriggerSet = new Set();
    for (const id of initialTriggerIds) {
      if (typeof id === 'string' && id.length > 0 && !this.seenTriggerSet.has(id)) {
        this.seenTriggerIds.push(id);
        this.seenTriggerSet.add(id);
      }
    }
    if (this.seenTriggerIds.length > this.maxTriggerIds) {
      const drop = this.seenTriggerIds.splice(0, this.seenTriggerIds.length - this.maxTriggerIds);
      for (const id of drop) this.seenTriggerSet.delete(id);
    }
  }

  recordOutbound(text) {
    const hash = hashContent(text);
    if (!this.hashSet.has(hash)) {
      this.hashes.push(hash);
      this.hashSet.add(hash);
      while (this.hashes.length > this.maxHashes) {
        const oldest = this.hashes.shift();
        this.hashSet.delete(oldest);
      }
      if (typeof this.onPersist === 'function') {
        this.onPersist(this.getHashes());
      }
    }
    return hash;
  }

  hasHash(hash) {
    return typeof hash === 'string' && this.hashSet.has(hash);
  }

  isEcho(text, precomputedHash = null) {
    if (text && hasBridgePrefix(text)) {
      return { isEcho: true, reason: 'bridge_prefix' };
    }
    if (precomputedHash && this.hashSet.has(precomputedHash)) {
      return { isEcho: true, reason: 'hash_match' };
    }
    if (text) {
      const h = hashContent(text);
      if (this.hashSet.has(h)) {
        return { isEcho: true, reason: 'hash_match', hash: h };
      }
    }
    return { isEcho: false, reason: null };
  }

  hasSeenTrigger(messageId) {
    if (!messageId || typeof messageId !== 'string') return false;
    return this.seenTriggerSet.has(messageId);
  }

  markTriggerSeen(messageId) {
    if (!messageId || typeof messageId !== 'string') return false;
    if (this.seenTriggerSet.has(messageId)) return false;
    this.seenTriggerIds.push(messageId);
    this.seenTriggerSet.add(messageId);
    while (this.seenTriggerIds.length > this.maxTriggerIds) {
      const oldest = this.seenTriggerIds.shift();
      this.seenTriggerSet.delete(oldest);
    }
    if (typeof this.onPersist === 'function') {
      this.onPersist();
    }
    return true;
  }

  getSeenTriggerIds() {
    return [...this.seenTriggerIds];
  }

  getHashes() {
    return [...this.hashes];
  }
}
