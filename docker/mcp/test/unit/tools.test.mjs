import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { propertyPath, toolDefinitions } from '../../src/tools.mjs';
import { createHttpServer, authorized } from '../../src/server.mjs';
import { DiceCloudError } from '../../src/dicecloud.mjs';

const C = 'AAAAAAAAAAAAAAAAA';
const P = 'BBBBBBBBBBBBBBBBB';
const O = 'CCCCCCCCCCCCCCCCC';

/** Records the methods called and answers from a table */
function fakeDiceCloud(answers = {}, sheet) {
  const calls = [];
  return {
    calls,
    async call(method, args) {
      calls.push([method, args]);
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer(args) : answer;
    },
    async creature() {
      if (!sheet) throw new DiceCloudError('not-found', 'no such creature');
      return structuredClone(sheet);
    },
    async characters() {
      return { userId: 'me', creatures: [{ _id: C, name: 'Brakka', owner: 'me', type: 'pc' }] };
    },
    async fillers(publication, params) {
      calls.push([publication, params]);
      return { nodes: [{ _id: 'n1', name: 'Elf', type: 'folder', root: { id: 'lib' } }], libraries: [{ _id: 'lib', name: 'SRD' }] };
    },
    async connection() { return {}; },
  };
}

const tool = (name) => toolDefinitions().find((t) => t.name === name);

test('every tool has a unique name, a description and annotations', () => {
  const tools = toolDefinitions();
  assert.equal(new Set(tools.map((t) => t.name)).size, tools.length);
  for (const t of tools) {
    assert.ok(t.config.description?.length > 20, t.name);
    assert.equal(t.config.annotations.readOnlyHint, !t.writes, t.name);
  }
});

test('property paths: dotted strings become arrays with numeric indexes', () => {
  assert.deepEqual(propertyPath('name'), ['name']);
  assert.deepEqual(propertyPath('values.1.value'), ['values', 1, 'value']);
  assert.deepEqual(propertyPath(['baseValue', 'calculation']), ['baseValue', 'calculation']);
});

test('use_action sends the headless action and passes advantage as a number', async () => {
  const dc = fakeDiceCloud({ 'actions.runHeadless': { status: 'done', actionId: 'x', log: [{ name: 'To hit', value: '17' }, { name: 'quiet', silenced: true }] } });
  const out = await tool('use_action').run(dc, { creatureId: C, actionId: P, advantage: 'disadvantage' });
  assert.deepEqual(dc.calls[0], ['actions.runHeadless', { creatureId: C, kind: 'action', propertyId: P, advantage: -1 }]);
  assert.deepEqual(out, { status: 'done', actionId: 'x', log: ['To hit: 17'] });
});

test('a choice comes back as a question that says how to answer it', async () => {
  const dc = fakeDiceCloud({
    'actions.runHeadless': { status: 'needs-input', kind: 'choose', index: 1, min: 1, max: 1, options: [{ _id: O, name: 'Fire', type: 'damage', summary: '3d6 fire' }] },
  });
  const out = await tool('cast_spell').run(dc, { creatureId: C, spellId: P, slotLevel: 3, choices: [[P]] });
  assert.deepEqual(dc.calls[0][1], { creatureId: C, kind: 'castSpell', propertyId: P, slotLevel: 3, choices: [[P]] });
  assert.equal(out.status, 'needs-input');
  assert.equal(out.question, 'Choose exactly 1 of these options (choice 1)');
  assert.deepEqual(out.options, [{ id: O, name: 'Fire', type: 'damage', summary: '3d6 fire' }]);
  assert.match(out.howToAnswer, /\[\["BBBBBBBBBBBBBBBBB"\]\]/);
});

test('adjust_attribute: damage is a positive increment, heal a negative one, set sets', async () => {
  const dc = fakeDiceCloud({ 'actions.runHeadless': { status: 'done', log: [] } });
  for (const [change, operation, value] of [['damage', 'increment', 4], ['heal', 'increment', -4], ['set', 'set', 4]]) {
    await tool('adjust_attribute').run(dc, { creatureId: C, propertyId: P, change, amount: 4 });
    assert.deepEqual(dc.calls.at(-1)[1], { creatureId: C, kind: 'damage', propertyId: P, operation, value });
  }
});

test('adjust_quantity: remove is a positive increment (DiceCloud subtracts it), add a negative one', async () => {
  const dc = fakeDiceCloud({});
  for (const [change, operation, value] of [['remove', 'increment', 3], ['add', 'increment', -3], ['set', 'set', 3]]) {
    await tool('adjust_quantity').run(dc, { propertyId: P, change, amount: 3 });
    assert.deepEqual(dc.calls.at(-1), ['creatureProperties.adjustQuantity', { _id: P, operation, value }]);
  }
});

test('rest and roll_check map to the headless kinds', async () => {
  const dc = fakeDiceCloud({ 'actions.runHeadless': { status: 'done', log: [] } });
  await tool('rest').run(dc, { creatureId: C, type: 'long' });
  assert.deepEqual(dc.calls.at(-1)[1], { creatureId: C, kind: 'rest', restType: 'longRest' });
  await tool('roll_check').run(dc, { creatureId: C, variableName: 'perception', dc: 15, advantage: 'advantage' });
  assert.deepEqual(dc.calls.at(-1)[1], { creatureId: C, kind: 'check', variableName: 'perception', dc: 15, advantage: 1 });
});

test('share_character looks the user up, and owner transfers ownership', async () => {
  const dc = fakeDiceCloud({ 'users.findUserByUsernameOrEmail': 'u2' });
  await tool('share_character').run(dc, { creatureId: C, username: 'woody', access: 'writer' });
  assert.deepEqual(dc.calls.at(-1), ['sharing.updateUserSharePermissions', { docRef: { id: C, collection: 'creatures' }, userId: 'u2', role: 'writer' }]);
  await tool('share_character').run(dc, { creatureId: C, username: 'woody', access: 'owner' });
  assert.deepEqual(dc.calls.at(-1), ['sharing.transferOwnership', { docRef: { id: C, collection: 'creatures' }, userId: 'u2' }]);
  const nobody = fakeDiceCloud({ 'users.findUserByUsernameOrEmail': undefined });
  await assert.rejects(tool('share_character').run(nobody, { creatureId: C, username: 'x', access: 'reader' }), /No DiceCloud user/);
});

test('insert_from_library goes to the top of the sheet or under a property that exists', async () => {
  const sheet = { props: [{ _id: P, type: 'propertySlot' }], creature: {}, variables: {}, logs: [] };
  const dc = fakeDiceCloud({ 'creatureProperties.insertPropertyFromLibraryNode': 'newId' }, sheet);
  await tool('insert_from_library').run(dc, { creatureId: C, nodeIds: [O] });
  assert.deepEqual(dc.calls.at(-1)[1], { nodeIds: [O], parentRef: { id: C, collection: 'creatures' } });
  await tool('insert_from_library').run(dc, { creatureId: C, nodeIds: [O], parentPropertyId: P });
  assert.deepEqual(dc.calls.at(-1)[1], { nodeIds: [O], parentRef: { id: P, collection: 'creatureProperties' } });
  await assert.rejects(tool('insert_from_library').run(dc, { creatureId: C, nodeIds: [O], parentPropertyId: O }), /No property/);
});

test('list_slot_fillers uses the class publication for classes and the slot one otherwise', async () => {
  const sheet = { props: [{ _id: P, type: 'propertySlot', name: 'Race' }, { _id: O, type: 'class', name: 'Fighter' }], creature: {}, variables: {}, logs: [] };
  const dc = fakeDiceCloud({}, sheet);
  const slot = await tool('list_slot_fillers').run(dc, { creatureId: C, slotId: P, query: 'elf' });
  assert.deepEqual(dc.calls.at(-1), ['slotFillers', [P, 'elf']]);
  assert.deepEqual(slot.options, [{ id: 'n1', name: 'Elf', type: 'folder', library: 'SRD' }]);
  await tool('list_slot_fillers').run(dc, { creatureId: C, slotId: O });
  assert.deepEqual(dc.calls.at(-1), ['classFillers', [O]]);
});

test('search_library returns ids under "id", like every other tool', async () => {
  const dc = fakeDiceCloud({ 'libraryNodes.searchHeadless': [{ _id: 'n1', name: 'Longsword', type: 'action' }] });
  const out = await tool('search_library').run(dc, { query: 'long', type: 'action' });
  assert.deepEqual(dc.calls[0], ['libraryNodes.searchHeadless', { searchTerm: 'long', type: 'action' }]);
  assert.deepEqual(out, [{ id: 'n1', name: 'Longsword', type: 'action' }]);
});

test('the bearer token is compared exactly', () => {
  assert.equal(authorized('Bearer abc', 'abc'), true);
  assert.equal(authorized('bearer abc', 'abc'), true);
  assert.equal(authorized('Bearer abcd', 'abc'), false);
  assert.equal(authorized(undefined, 'abc'), false);
  assert.equal(authorized(undefined, undefined), true);
});

// ── over HTTP, with the SDK's own client ─────────────────────────────────────
async function withServer(config, dc, fn) {
  const server = createHttpServer({ token: 'test-token-0123456789', readOnly: false, ...config }, dc);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(url);
  } finally {
    server.close();
  }
}

async function connect(url, token = 'test-token-0123456789') {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  return client;
}

test('over HTTP: tools are listed with their schemas and a call returns JSON text', async () => {
  const sheet = { creature: { _id: C, name: 'Brakka' }, props: [], variables: {}, logs: [] };
  await withServer({}, fakeDiceCloud({}, sheet), async (url) => {
    const client = await connect(url);
    const { tools } = await client.listTools();
    assert.equal(tools.length, toolDefinitions().length);
    const useAction = tools.find((t) => t.name === 'use_action');
    assert.deepEqual(useAction.inputSchema.required.sort(), ['actionId', 'creatureId']);
    const result = await client.callTool({ name: 'get_character', arguments: { creatureId: C } });
    assert.equal(JSON.parse(result.content[0].text).name, 'Brakka');
    await client.close();
  });
});

test('over HTTP: DiceCloud errors are tool errors, bad arguments are refused', async () => {
  await withServer({}, fakeDiceCloud({}), async (url) => {
    const client = await connect(url);
    const missing = await client.callTool({ name: 'get_character', arguments: { creatureId: C } });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /^not-found:/);
    const bad = await client.callTool({ name: 'get_character', arguments: { creatureId: 'short' } });
    assert.equal(bad.isError, true);
    await client.close();
  });
});

test('over HTTP: read-only mode lists only the tools that change nothing', async () => {
  await withServer({ readOnly: true }, fakeDiceCloud({}), async (url) => {
    const client = await connect(url);
    const { tools } = await client.listTools();
    const expected = toolDefinitions().filter((t) => !t.writes).map((t) => t.name).sort();
    assert.deepEqual(tools.map((t) => t.name).sort(), expected);
    assert.ok(!tools.some((t) => t.name === 'use_action'));
    await client.close();
  });
});

test('over HTTP: a wrong or missing token is refused, GET is not allowed, health answers', async () => {
  await withServer({}, fakeDiceCloud({}), async (url) => {
    await assert.rejects(connect(url, 'wrong-token-0123456789'), /401|Unauthorized/);
    const noAuth = await fetch(`${url}/mcp`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    assert.equal(noAuth.status, 401);
    const get = await fetch(`${url}/mcp`, { headers: { authorization: 'Bearer test-token-0123456789' } });
    assert.equal(get.status, 405);
    const health = await fetch(`${url}/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await fetch(`${url}/elsewhere`)).status, 404);
  });
});

test('over HTTP: health fails when DiceCloud cannot be reached', async () => {
  const dc = fakeDiceCloud({});
  dc.connection = async () => { throw new DiceCloudError('unavailable', 'down'); };
  await withServer({}, dc, async (url) => {
    const health = await fetch(`${url}/healthz`);
    assert.equal(health.status, 503);
    assert.match((await health.json()).error, /unavailable: down/);
  });
});
