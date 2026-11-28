import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DiceCloud, DiceCloudError } from '../../src/dicecloud.mjs';
import { LoginError } from '../../../library-sync/src/ddp.mjs';

/** Stands in for the DDP connection: records calls, answers from a script */
class FakeDDP {
  constructor(script) {
    this.script = script;
    this.closed = true;
    this.calls = [];
    this.collections = new Map();
    this.subs = [];
  }
  col(name) {
    if (!this.collections.has(name)) this.collections.set(name, new Map());
    return this.collections.get(name);
  }
  async connect() {
    if (this.script.connectError) throw new Error(this.script.connectError);
    this.closed = false;
  }
  async login(username, password) {
    this.calls.push(['password-login', username]);
    if (password !== 'right') throw new LoginError('login failed: 403 Incorrect password');
    return { id: 'user1', token: `token${this.script.tokens = (this.script.tokens || 0) + 1}` };
  }
  async call(method, params) {
    this.calls.push([method, params]);
    if (method === 'login') {
      return this.script.resumeWorks ? { result: { id: 'user1', token: params[0].resume } } : { error: { error: 403, reason: 'expired' } };
    }
    const answer = this.script.methods?.[method];
    return typeof answer === 'function' ? answer(params, this) : answer ?? { result: 'ok' };
  }
  async sub(name, params) {
    const id = String(this.subs.length + 1);
    this.subs.push({ name, params, id, open: true });
    const fill = this.script.publications?.[name];
    if (!fill) return { ok: false, error: { error: 404, reason: `no publication ${name}` }, id };
    fill(this, params);
    return { ok: true, id };
  }
  async unsub(id) {
    if (this.closed) return new Promise(() => {});   // a closed socket never answers
    this.subs.find((s) => s.id === id).open = false;
    await new Promise((r) => setTimeout(r, 5));
  }
  close() { this.closed = true; }
}

function client(script, options = {}) {
  const made = [];
  const dc = new DiceCloud({
    wsUrl: 'ws://x/websocket', username: 'bot', password: options.password ?? 'right',
    loginRetryMs: options.loginRetryMs ?? 60000,
    keepOpenMs: options.keepOpenMs ?? 60000,
    settleMs: options.settleMs ?? 3000,
    createDDP: () => { const d = new FakeDDP(script); made.push(d); return d; },
  });
  return { dc, made };
}

test('logs in once and shares the connection between concurrent callers', async () => {
  const { dc, made } = client({});
  await Promise.all([dc.call('a', {}), dc.call('b', {}), dc.connection()]);
  assert.equal(made.length, 1);
  assert.equal(made[0].calls.filter((c) => c[0] === 'password-login').length, 1);
  assert.equal(dc.userId, 'user1');
});

test('after the connection drops it resumes the session instead of logging in with the password again', async () => {
  const script = { resumeWorks: true };
  const { dc, made } = client(script);
  await dc.call('a', {});
  made[0].closed = true;
  await dc.call('b', {});
  assert.equal(made.length, 2);
  assert.deepEqual(made[1].calls[0], ['login', [{ resume: 'token1' }]]);
  assert.equal(made[1].calls.filter((c) => c[0] === 'password-login').length, 0);
});

test('falls back to the password when the resume token was refused', async () => {
  const { dc, made } = client({ resumeWorks: false });
  await dc.call('a', {});
  made[0].closed = true;
  await dc.call('b', {});
  assert.equal(made[1].calls.filter((c) => c[0] === 'password-login').length, 1);
});

test('refused credentials are not retried until the wait is over', async () => {
  const { dc, made } = client({}, { password: 'wrong' });
  await assert.rejects(dc.call('a', {}), (e) => e instanceof DiceCloudError && e.code === 'login-failed');
  await assert.rejects(dc.call('a', {}), /next attempt in/);
  assert.equal(made.length, 1);
});

test('an unreachable server is reported and tried again on the next call', async () => {
  const script = { connectError: 'ECONNREFUSED' };
  const { dc, made } = client(script);
  await assert.rejects(dc.call('a', {}), (e) => e.code === 'unavailable' && /ECONNREFUSED/.test(e.message));
  delete script.connectError;
  assert.equal(await dc.call('a', {}), 'ok');
  assert.equal(made.length, 2);
});

test('method errors keep the Meteor error code, and the argument object is sent as the only parameter', async () => {
  const { dc, made } = client({ methods: { bad: { error: { error: 'not-found', reason: 'Nope' } } } });
  await assert.rejects(dc.call('bad', { x: 1 }), (e) => e.code === 'not-found' && e.message === 'Nope');
  assert.deepEqual(made[0].calls.at(-1), ['bad', [{ x: 1 }]]);
});

test('a call refused by the rate limiter is retried after the wait the server gives', async () => {
  let attempts = 0;
  const { dc } = client({
    methods: {
      busy: () => (++attempts < 2
        ? { error: { error: 'too-many-requests', reason: 'slow down', details: { timeToReset: 20 } } }
        : { result: 'done' }),
    },
  });
  assert.equal(await dc.call('busy', {}), 'done');
  assert.equal(attempts, 2);
});

test('a long rate-limit wait is not sat out', async () => {
  const { dc } = client({ methods: { busy: { error: { error: 'too-many-requests', details: { timeToReset: 60000 } } } } });
  await assert.rejects(dc.call('busy', {}), (e) => e.code === 'too-many-requests');
});

test('a call the connection drops is reported as unavailable, not repeated', async () => {
  let calls = 0;
  const { dc } = client({ methods: { drop: () => { calls++; throw new Error('socket closed'); } } });
  await assert.rejects(dc.call('drop', {}), (e) => e instanceof DiceCloudError && e.code === 'unavailable' && /socket closed/.test(e.message));
  assert.equal(calls, 1);
});

test('a library subscription whose connection dropped does not hold up the next read', async () => {
  const { dc, made } = client({
    publications: {
      slotFillers(ddp) {
        ddp.col('libraryNodes').set('n', { _id: 'n' });
        ddp.closed = true;   // the socket goes away before we unsubscribe
      },
    },
  });
  const started = Date.now();
  await dc.fillers('slotFillers', ['s']);
  await dc.fillers('slotFillers', ['s']);   // the lock was released and a new connection opened
  assert.ok(Date.now() - started < 1000, 'returned without waiting on the dead connection');
  assert.equal(made.length, 2);
});

test('a character stays subscribed between reads, as an open sheet does, and closes when idle', async () => {
  const { dc, made } = client({
    publications: { singleCharacter(ddp, [id]) { ddp.col('creatures').set(id, { _id: id, name: 'A' }); } },
  }, { keepOpenMs: 1000 });
  await dc.creature('c1');
  await new Promise((r) => setTimeout(r, 100));
  await dc.creature('c1');
  assert.equal(made[0].subs.length, 1, 'one subscription for both reads');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(made[0].subs[0].open, true, 'still open between uses');
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(made[0].subs[0].open, false, 'closed after keepOpenMs without use');
  await dc.creature('c1');
  assert.equal(made[0].subs.length, 2, 'opened again on the next read');
});

test('after a reconnect the character is subscribed again on the new connection', async () => {
  const { dc, made } = client({
    publications: { singleCharacter(ddp, [id]) { ddp.col('creatures').set(id, { _id: id, name: 'A' }); } },
  });
  await dc.creature('c1');
  made[0].closed = true;
  const sheet = await dc.creature('c1');
  assert.equal(sheet.creature.name, 'A');
  assert.equal(made[1].subs.length, 1);
});

test('a read waits for a pending recompute, but not for ever', async () => {
  const { dc } = client({
    publications: {
      singleCharacter(ddp, [id]) {
        ddp.col('creatures').set(id, { _id: id });
        ddp.col('creatureProperties').set('p', { _id: 'p', root: { id }, dirty: true, value: 1 });
        setTimeout(() => ddp.col('creatureProperties').set('p', { _id: 'p', root: { id }, dirty: false, value: 2 }), 300);
      },
    },
  });
  const sheet = await dc.creature('c1');
  assert.equal(sheet.props[0].value, 2);

  const stuck = client({
    publications: {
      singleCharacter(ddp, [id]) {
        ddp.col('creatures').set(id, { _id: id });
        ddp.col('creatureProperties').set('p', { _id: 'p', root: { id }, dirty: true });
      },
    },
  }, { settleMs: 300 });
  const started = Date.now();
  await stuck.dc.creature('c1');
  assert.ok(Date.now() - started < 1500, 'gave up after settleMs');
});

test('a creature snapshot holds only that creature and is a copy', async () => {
  const { dc, made } = client({
    publications: {
      singleCharacter(ddp, [id]) {
        ddp.col('creatures').set(id, { _id: id, name: 'A' });
        ddp.col('creatureProperties').set('p1', { _id: 'p1', root: { id } });
        ddp.col('creatureProperties').set('p2', { _id: 'p2', root: { id: 'someone-else' } });
        ddp.col('creatureVariables').set('v', { _creatureId: id, strength: { value: 3 } });
        ddp.col('creatureLogs').set('l', { creatureId: id });
      },
    },
  });
  const sheet = await dc.creature('c1');
  assert.deepEqual(sheet.props.map((p) => p._id), ['p1']);
  assert.equal(sheet.variables.strength.value, 3);
  assert.equal(sheet.logs.length, 1);
  sheet.creature.name = 'changed';
  assert.equal(made[0].col('creatures').get('c1').name, 'A');
});

test('a creature that is not visible is not-found, and its subscription is closed', async () => {
  const { dc, made } = client({ publications: { singleCharacter() {} } });
  await assert.rejects(dc.creature('c1'), (e) => e.code === 'not-found');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(made[0].subs[0].open, false);
  assert.equal(dc.watched.size, 0);
});

test('the character list leaves out characters that are only open for reading', async () => {
  const { dc } = client({
    publications: {
      singleCharacter(ddp, [id]) { ddp.col('creatures').set(id, { _id: id, type: 'pc', owner: 'someone', public: true }); },
      characterList(ddp) { ddp.col('creatures').set('mine', { _id: 'mine', type: 'pc', owner: 'user1' }); },
    },
  });
  await dc.creature('publicOne');
  const { creatures } = await dc.characters();
  assert.deepEqual(creatures.map((c) => c._id), ['mine']);
});

test('library results are copies, not the connection\'s live documents', async () => {
  const { dc, made } = client({ publications: { slotFillers(ddp) { ddp.col('libraryNodes').set('n', { _id: 'n', name: 'Elf' }); } } });
  const { nodes } = await dc.fillers('slotFillers', ['s']);
  nodes[0].name = 'changed';
  assert.equal(made[0].col('libraryNodes').get('n').name, 'Elf');
});

test('a refused subscription is an error', async () => {
  const { dc } = client({ publications: {} });
  await assert.rejects(dc.fillers('slotFillers', ['s']), (e) => e.code === '404');
});

test('publications that fill the same collection never overlap', async () => {
  let open = 0;
  let maxOpen = 0;
  const { dc } = client({
    publications: {
      slotFillers() { open++; maxOpen = Math.max(maxOpen, open); },
      classFillers() { open++; maxOpen = Math.max(maxOpen, open); },
    },
  });
  const origUnsub = FakeDDP.prototype.unsub;
  FakeDDP.prototype.unsub = async function (id) { await origUnsub.call(this, id); open--; };
  try {
    await Promise.all([dc.fillers('slotFillers', ['a']), dc.fillers('classFillers', ['b']), dc.fillers('slotFillers', ['c'])]);
  } finally {
    FakeDDP.prototype.unsub = origUnsub;
  }
  assert.equal(maxOpen, 1);
});
