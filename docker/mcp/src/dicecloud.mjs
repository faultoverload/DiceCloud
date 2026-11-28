// The DiceCloud side: one logged-in DDP connection, reopened when it drops, with helpers to call
// methods and to read a publication once. Reuses the library sync's DDP client.
import { DDP, LoginError, errorText } from '../../library-sync/src/ddp.mjs';

/** An error from DiceCloud, or about reaching it, with Meteor's error code */
export class DiceCloudError extends Error {
  constructor(code, reason, details) {
    super(reason || code);
    this.code = code;
    this.details = details;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const UNSUB_TIMEOUT_MS = 15000;
const KEEP_OPEN_MS = 10 * 60 * 1000;
const SETTLE_MS = 3000;

export class DiceCloud {
  /**
   * @param {object} options
   * @param {string} options.wsUrl  ws(s)://host/websocket
   * @param {string} options.username
   * @param {string} options.password
   * @param {number} [options.loginRetryMs] Wait this long after refused credentials before trying again
   * @param {(url: string) => DDP} [options.createDDP] Makes the connection (tests pass a fake)
   * @param {number} [options.keepOpenMs] How long a character stays subscribed after its last use
   * @param {number} [options.settleMs] How long a read waits for a pending recompute
   */
  constructor({
    wsUrl, username, password, loginRetryMs = 60000, createDDP = (url) => new DDP(url),
    keepOpenMs = KEEP_OPEN_MS, settleMs = SETTLE_MS,
  }) {
    this.keepOpenMs = keepOpenMs;
    this.settleMs = settleMs;
    this.watched = new Map();
    this.wsUrl = wsUrl;
    this.username = username;
    this.password = password;
    this.loginRetryMs = loginRetryMs;
    this.createDDP = createDDP;
    this.ddp = null;
    this.userId = null;
    this.resumeToken = null;
    this.opening = null;
    this.loginFailure = null;
    this.locks = new Map();
  }

  get connected() {
    return !!(this.ddp && !this.ddp.closed && this.userId);
  }

  /** The open, logged-in connection; opens one if needed. Concurrent callers share one attempt. */
  async connection() {
    if (this.connected) return this.ddp;
    if (!this.opening) this.opening = this.open().finally(() => { this.opening = null; });
    return this.opening;
  }

  async open() {
    // Refused credentials are not retried on every request
    if (this.loginFailure && Date.now() - this.loginFailure.at < this.loginRetryMs) {
      throw new DiceCloudError('login-failed', `${this.loginFailure.message} (next attempt in `
        + `${Math.ceil((this.loginRetryMs - (Date.now() - this.loginFailure.at)) / 1000)} s)`);
    }
    const ddp = this.createDDP(this.wsUrl);
    try {
      await ddp.connect();
      // DiceCloud keeps 20 login tokens per user and drops the oldest, so a password login on
      // every reconnect would sign the account out elsewhere. Resume the session when possible.
      let login;
      if (this.resumeToken) {
        const resumed = await ddp.call('login', [{ resume: this.resumeToken }]);
        if (!resumed.error) login = resumed.result;
      }
      if (!login) login = await ddp.login(this.username, this.password);
      this.ddp?.close();
      this.ddp = ddp;
      this.userId = login.id;
      this.resumeToken = login.token;
      this.loginFailure = null;
      return ddp;
    } catch (e) {
      ddp.close();
      if (e instanceof LoginError) {
        this.loginFailure = { at: Date.now(), message: e.message };
        throw new DiceCloudError('login-failed', e.message);
      }
      throw new DiceCloudError('unavailable', `cannot reach DiceCloud at ${this.wsUrl}: ${e.message}`);
    }
  }

  /**
   * Calls a method with one argument object, as DiceCloud's validated methods expect. A call
   * refused by the rate limiter did not run, so it is retried after the wait the server gives.
   */
  async call(method, args, { retries = 2 } = {}) {
    for (let attempt = 0; ; attempt++) {
      const ddp = await this.connection();
      let reply;
      try {
        reply = await ddp.call(method, args === undefined ? [] : [args]);
      } catch (e) {
        // The connection dropped or the server never answered. The call may or may not have
        // run, so it is not repeated.
        throw new DiceCloudError('unavailable', `no answer from DiceCloud for ${method}: ${e.message}`);
      }
      if (!reply.error) return reply.result;
      const { error, reason, details } = reply.error;
      const wait = Number(details?.timeToReset);
      if (error === 'too-many-requests' && attempt < retries && wait > 0 && wait <= 10000) {
        await sleep(wait + 100);
        continue;
      }
      throw new DiceCloudError(String(error ?? 'error'), reason || reply.error.message || errorText(reply.error), details);
    }
  }

  /**
   * Runs fn with no other holder of the same lock. Documents from all subscriptions land in one
   * map per collection, so two publications that fill the same collection must not overlap.
   */
  async withLock(key, fn) {
    const previous = this.locks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    const chained = previous.then(() => current);
    this.locks.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }

  /**
   * Subscribes, waits until the server has sent everything, lets select() copy what it needs from
   * the received collections, then unsubscribes. Returns what select() returned. `lock` names the
   * collection the publication shares with others.
   */
  async snapshot(publication, params, select, lock = publication) {
    return this.withLock(lock, async () => {
      const ddp = await this.connection();
      let sub;
      try {
        sub = await ddp.sub(publication, params);
      } catch (e) {
        throw new DiceCloudError('unavailable', `no answer from DiceCloud for ${publication}: ${e.message}`);
      }
      try {
        if (!sub.ok) {
          throw new DiceCloudError(String(sub.error?.error ?? 'subscription-refused'), errorText(sub.error));
        }
        return structuredClone(select(ddp));
      } finally {
        // Wait for the server to withdraw this subscription's documents before the next one starts.
        // A closed connection has nothing left to withdraw, and would never answer.
        if (sub.ok && !ddp.closed) await ddp.unsub(sub.id, UNSUB_TIMEOUT_MS).catch(() => {});
      }
    });
  }

  /**
   * Keeps a creature's sheet subscription open, as a browser tab with the sheet would, for
   * keepOpenMs after the last use. DiceCloud recomputes a creature only while someone is
   * subscribed to it: a change made with nobody watching (an insert into a slot, an edited
   * calculation) waits, and a subscription closed straight after reading drops the recompute it
   * set off. Returns the subscription's entry once it is ready.
   */
  async watch(creatureId) {
    const ddp = await this.connection();
    let entry = this.watched.get(creatureId);
    if (entry && entry.ddp !== ddp) {
      // Opened on a connection that has since dropped
      clearTimeout(entry.timer);
      this.watched.delete(creatureId);
      entry = undefined;
    }
    if (!entry) {
      entry = { ddp, ready: this.subscribe(ddp, 'singleCharacter', [creatureId]) };
      this.watched.set(creatureId, entry);
      entry.ready.catch(() => this.unwatch(creatureId, entry));
    }
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.unwatch(creatureId, entry), this.keepOpenMs);
    entry.timer.unref?.();
    await entry.ready;
    return entry;
  }

  async subscribe(ddp, publication, params) {
    let sub;
    try {
      sub = await ddp.sub(publication, params);
    } catch (e) {
      throw new DiceCloudError('unavailable', `no answer from DiceCloud for ${publication}: ${e.message}`);
    }
    if (!sub.ok) throw new DiceCloudError(String(sub.error?.error ?? 'subscription-refused'), errorText(sub.error));
    return sub.id;
  }

  unwatch(creatureId, entry) {
    if (this.watched.get(creatureId) !== entry) return;
    clearTimeout(entry.timer);
    this.watched.delete(creatureId);
    entry.ready.then((subId) => {
      if (!entry.ddp.closed) entry.ddp.unsub(subId, UNSUB_TIMEOUT_MS).catch(() => {});
    }, () => {});
  }

  /**
   * Everything the character sheet shows, for one creature. When the server still has a
   * recompute to do (properties marked dirty), waits up to settleMs for it.
   */
  async creature(creatureId) {
    const entry = await this.watch(creatureId);
    const { ddp } = entry;
    const read = () => {
      const creature = ddp.col('creatures').get(creatureId);
      if (!creature) return undefined;
      return {
        creature,
        props: [...ddp.col('creatureProperties').values()].filter((p) => p.root?.id === creatureId),
        variables: [...ddp.col('creatureVariables').values()].find((v) => v._creatureId === creatureId) || {},
        logs: [...ddp.col('creatureLogs').values()].filter((log) => log.creatureId === creatureId),
      };
    };
    let sheet = read();
    if (!sheet) {
      this.unwatch(creatureId, entry);
      throw new DiceCloudError('not-found', `No creature ${creatureId}, or it is not shared with this account`);
    }
    const pending = (s) => s.creature.dirty || s.props.some((p) => p.dirty && !p.removed);
    const deadline = Date.now() + this.settleMs;
    while (pending(sheet) && Date.now() < deadline && !ddp.closed) {
      await sleep(200);
      sheet = read() || sheet;
    }
    return structuredClone(sheet);
  }

  /** Characters this account owns or that are shared with it */
  async characters() {
    return this.snapshot('characterList', [], (ddp) => ({
      userId: this.userId,
      // Characters kept open by watch() share the collection; list only what the list publishes
      creatures: [...ddp.col('creatures').values()].filter((c) => c.type === 'pc'
        && (c.owner === this.userId || (c.writers || []).includes(this.userId) || (c.readers || []).includes(this.userId))),
    }));
  }

  /** Library nodes offered for a slot (publication slotFillers) or for a class (classFillers) */
  async fillers(publication, params) {
    return this.snapshot(publication, params, (ddp) => ({
      nodes: [...ddp.col('libraryNodes').values()],
      libraries: [...ddp.col('libraries').values()],
    }), 'libraryNodes');
  }

  close() {
    for (const entry of this.watched.values()) clearTimeout(entry.timer);
    this.watched.clear();
    this.ddp?.close();
    this.ddp = null;
  }
}
