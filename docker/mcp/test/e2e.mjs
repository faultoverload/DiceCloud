// End-to-end test of the MCP server against a real DiceCloud. Run by run.sh, in two steps:
//
//   node e2e.mjs prepare <ws url> <state file>   creates the users and library content over DDP
//   node e2e.mjs check <state file>              drives the MCP server with the SDK's client
//
// The state file carries the throwaway users' credentials between the steps.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DDP } from '../../library-sync/src/ddp.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (ok, name, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
  if (!ok) failures.push(name);
};
/** Retries until fn() returns something truthy */
async function eventually(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = undefined; }
    if (v || Date.now() > end) return v;
    await sleep(1000);
  }
}

async function ddpUser(url, username) {
  const ddp = new DDP(url);
  await ddp.connect();
  const password = crypto.randomBytes(12).toString('hex');
  const r = await ddp.call('createUser', [{
    username, email: `${username}@example.invalid`,
    password: { digest: crypto.createHash('sha256').update(password).digest('hex'), algorithm: 'sha-256' },
  }]);
  if (r.error) throw new Error(`createUser ${username}: ${r.error.reason}`);
  const call = async (method, args) => {
    const reply = await ddp.call(method, [args]);
    if (reply.error) throw new Error(`${method}: ${reply.error.reason || reply.error.error}`);
    return reply.result;
  };
  return { ddp, username, password, call };
}

// ── step 1: users and library content ────────────────────────────────────────
async function prepare(url, stateFile) {
  const suffix = crypto.randomBytes(3).toString('hex');
  const bot = await ddpUser(url, `mcpbot${suffix}`);
  const dm = await ddpUser(url, `mcpdm${suffix}`);

  // The bot's own library: a ruleset that every new character gets, a race, and things to add
  const libraryId = await bot.call('libraries.insert', { name: 'E2E library' });
  const inLibrary = { id: libraryId, collection: 'libraries' };
  const under = (id) => ({ id, collection: 'libraryNodes' });
  const node = async (libraryNode, parentRef) => {
    await sleep(1100);   // libraryNodes.insert allows 5 calls per 5 seconds
    return bot.call('libraryNodes.insert', { libraryNode, parentRef });
  };
  const ruleset = await node({ type: 'folder', name: 'E2E ruleset', fillSlots: true, libraryTags: ['base'] }, inLibrary);
  await node({ type: 'attribute', name: 'Strength', variableName: 'strength', attributeType: 'ability', baseValue: { calculation: '16' } }, under(ruleset));
  await node({ type: 'skill', name: 'Athletics', variableName: 'athletics', skillType: 'skill', ability: 'strength', baseProficiency: 1 }, under(ruleset));
  await node({ type: 'attribute', name: 'Hit Points', variableName: 'hitPoints', attributeType: 'healthBar', baseValue: { calculation: '12' } }, under(ruleset));
  await node({ type: 'attribute', name: 'Armor Class', variableName: 'armor', attributeType: 'stat', baseValue: { calculation: '15' } }, under(ruleset));
  await node({
    type: 'attribute', name: '1st Level Slots', variableName: 'slotLevel1', attributeType: 'spellSlot',
    spellSlotLevel: { calculation: '1' }, baseValue: { calculation: '2' }, reset: 'longRest',
  }, under(ruleset));
  await node({ type: 'attribute', name: 'Pick score', variableName: 'pickScore', attributeType: 'utility', ignoreUpperLimit: true }, under(ruleset));
  await node({ type: 'toggle', name: 'Rage', variableName: 'rage', showUI: true, enabled: true }, under(ruleset));
  await node({
    type: 'propertySlot', name: 'Race', slotType: 'folder', slotTags: ['race'], quantityExpected: { calculation: '1' },
  }, under(ruleset));

  const elf = await node({ type: 'folder', name: 'E2E elf', fillSlots: true, libraryTags: ['race'] }, inLibrary);
  await node({ type: 'feature', name: 'Darkvision' }, under(elf));
  const sword = await node({
    type: 'action', name: 'E2E longsword', actionType: 'attack', attackRoll: { calculation: '5' }, target: 'singleTarget', searchable: true,
  }, inLibrary);
  await node({ type: 'damage', amount: { calculation: '1d8+3' }, damageType: 'slashing', target: 'target' }, under(sword));
  const pick = await node({ type: 'action', name: 'E2E pick', actionType: 'action', target: 'self', searchable: true }, inLibrary);
  const branch = await node({ type: 'branch', branchType: 'choice', name: 'Pick one' }, under(pick));
  const low = await node({ type: 'folder', name: 'Low' }, under(branch));
  await node({ type: 'adjustment', target: 'self', stat: 'pickScore', operation: 'set', amount: { calculation: '1' } }, under(low));
  const high = await node({ type: 'folder', name: 'High' }, under(branch));
  await node({ type: 'adjustment', target: 'self', stat: 'pickScore', operation: 'set', amount: { calculation: '2' } }, under(high));
  await node({ type: 'spell', name: 'E2E magic missile', level: 1, alwaysPrepared: true, target: 'self', searchable: true }, inLibrary);
  await node({ type: 'item', name: 'E2E arrows', quantity: 20, searchable: true }, inLibrary);

  // The DM's characters: one shared with the bot, one not
  const shared = await dm.call('creatures.insertCreature', { name: 'DM shared hero', startingLevel: 0 });
  const secret = await dm.call('creatures.insertCreature', { name: 'DM private hero', startingLevel: 0 });
  const botId = await dm.call('users.findUserByUsernameOrEmail', { usernameOrEmail: bot.username });
  await dm.call('sharing.updateUserSharePermissions', { docRef: { id: shared, collection: 'creatures' }, userId: botId, role: 'writer' });

  fs.writeFileSync(stateFile, JSON.stringify({
    url, bot: { username: bot.username, password: bot.password }, dm: { username: dm.username, password: dm.password },
    shared, secret, ruleset,
  }), { mode: 0o600 });
  bot.ddp.close();
  dm.ddp.close();
  console.log(`prepared users ${bot.username} and ${dm.username}`);
}

// ── step 2: the MCP server ───────────────────────────────────────────────────
async function connect(url, token) {
  const client = new Client({ name: 'e2e', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  return client;
}

async function run(stateFile) {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const { MCP_URL, MCP_TOKEN, MCP_READONLY_URL } = process.env;
  const client = await connect(MCP_URL, MCP_TOKEN);
  const raw = (name, args = {}) => client.callTool({ name, arguments: args });
  const call = async (name, args = {}) => {
    const r = await raw(name, args);
    if (r.isError) throw new Error(`${name}: ${r.content[0]?.text}`);
    return JSON.parse(r.content[0].text);
  };
  const callSafe = async (name, args) => { try { return await call(name, args); } catch (e) { return { error: e.message }; } };

  // Access
  const unauthorised = await fetch(`${MCP_URL}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  check(unauthorised.status === 401, 'a request without the token is refused');
  const { tools } = await client.listTools();
  check(tools.length === 25, 'all 25 tools are listed', tools.map((t) => t.name));

  const characters = await call('list_characters');
  const sharedEntry = characters.find((c) => c.id === state.shared);
  check(sharedEntry?.access === 'writer' && !characters.some((c) => c.id === state.secret),
    'list_characters shows a character shared with the account, not one that is not', characters);
  const secret = await raw('get_character', { creatureId: state.secret });
  check(secret.isError && /^not-found:/.test(secret.content[0].text), 'an unshared character cannot be read', secret.content[0]?.text);

  // Building a character
  const created = await call('create_character', { name: 'E2E hero', alignment: 'Neutral Good' });
  const heroId = created.id;
  const race = await eventually(async () => {
    const slots = await call('list_slots', { creatureId: heroId });
    const ruleset = slots.find((s) => s.name === 'Ruleset');
    const r = slots.find((s) => s.name === 'Race');
    return ruleset?.contains?.includes('E2E ruleset') && r?.spaceLeft === 1 ? r : undefined;
  });
  check(!!race, 'a new character gets the only ruleset, and its Race slot is empty');
  const fillers = race ? await call('list_slot_fillers', { creatureId: heroId, slotId: race.id }) : {};
  const elf = fillers.options?.find((o) => o.name === 'E2E elf');
  check(!!elf && elf.library === 'E2E library', 'list_slot_fillers offers the race', fillers);
  if (elf) await call('insert_from_library', { creatureId: heroId, nodeIds: [elf.id], parentPropertyId: race.id });
  const filled = await eventually(async () => {
    const r = (await call('list_slots', { creatureId: heroId })).find((s) => s.name === 'Race');
    return r?.contains?.includes('E2E elf') && r.spaceLeft === 0;
  });
  check(!!filled, 'insert_from_library fills the slot', !filled && {
    slots: await callSafe('list_slots', { creatureId: heroId }),
    elf: await callSafe('find_properties', { creatureId: heroId, query: 'E2E elf', includeInactive: true }),
  });

  const found = await call('search_library', { query: 'E2E' });
  const nodeNamed = (name) => found.find((n) => n.name === name)?.id;
  check(['E2E longsword', 'E2E pick', 'E2E magic missile', 'E2E arrows'].every(nodeNamed) && !nodeNamed('E2E ruleset'),
    'search_library finds the searchable nodes only', found.map((n) => n.name));
  await call('insert_from_library', {
    creatureId: heroId, nodeIds: ['E2E longsword', 'E2E pick', 'E2E magic missile', 'E2E arrows'].map(nodeNamed),
  });

  // Reading
  const sheet = await eventually(async () => {
    const s = await call('get_character', { creatureId: heroId });
    return s.abilities?.[0]?.modifier === 3 && s.hitPoints?.[0]?.current === 12 && s.spellSlots?.[0]?.current === 2 ? s : undefined;
  });
  check(!!sheet && sheet.stats.find((x) => x.variableName === 'armor')?.value === 15
    && sheet.toggles?.find((t) => t.name === 'Rage')?.on === true && sheet.alignment === 'Neutral Good',
  'get_character summarises abilities, hit points, stats, slots and toggles', sheet);
  const stats = await call('get_stats', { creatureId: heroId, names: ['strength', 'armor', 'noSuchThing'] });
  check(stats.strength?.value === 16 && stats.armor?.value === 15 && stats.noSuchThing === null, 'get_stats looks up variables', stats);
  // Just inserted: DiceCloud computes the attack bonus shortly after
  const actions = await eventually(async () => {
    const list = await call('list_actions', { creatureId: heroId });
    return list.some((a) => a.name === 'E2E longsword' && a.attackBonus === 5) ? list : undefined;
  }) || await callSafe('list_actions', { creatureId: heroId });
  const sword = actions.find?.((a) => a.name === 'E2E longsword');
  const pick = actions.find?.((a) => a.name === 'E2E pick');
  check(sword?.attackBonus === 5 && !!pick, 'list_actions lists the attack with its bonus', actions);
  const detail = sword ? await call('get_property', { creatureId: heroId, propertyId: sword.id }) : {};
  check(detail.attackRoll?.calculation === '5' && !JSON.stringify(detail).includes('parseNode'),
    'get_property returns the fields without engine internals', detail);

  // Rolling
  const attack = await call('use_action', { creatureId: heroId, actionId: sword.id, advantage: 'advantage' });
  check(attack.status === 'done' && attack.log.some((l) => /1d20 \[ (~~)?\d+(~~)?, (~~)?\d+(~~)? \]/.test(l)),
    'use_action rolls an attack with advantage', attack);
  const asked = await call('use_action', { creatureId: heroId, actionId: pick.id });
  check(asked.status === 'needs-input' && asked.options?.map((o) => o.name).join() === 'Low,High',
    'use_action asks when the action has a choice', asked);
  const high = asked.options?.find((o) => o.name === 'High');
  const picked = await call('use_action', { creatureId: heroId, actionId: pick.id, choices: [[high?.id]] });
  const pickScore = await eventually(async () => (await call('get_stats', { creatureId: heroId, names: ['pickScore'] })).pickScore?.value === 2);
  check(picked.status === 'done' && !!pickScore, 'answering the choice applies the chosen option', picked);

  const spells = await call('list_spells', { creatureId: heroId });
  const missile = spells.spells.find((s) => s.name === 'E2E magic missile');
  check(missile?.castable === true && spells.spellSlots[0]?.current === 2, 'list_spells shows the castable spell and slots', spells);
  const cast = await call('cast_spell', { creatureId: heroId, spellId: missile.id });
  const slotSpent = await eventually(async () => (await call('list_spells', { creatureId: heroId })).spellSlots[0]?.current === 1);
  check(cast.status === 'done' && cast.log.some((l) => l.startsWith('Casting using a level 1 spell slot')) && !!slotSpent,
    'cast_spell spends a slot', cast);
  const noSlot = await raw('cast_spell', { creatureId: heroId, spellId: missile.id, slotLevel: 2 });
  check(noSlot.isError && /^no-spell-slot:/.test(noSlot.content[0].text), 'cast_spell with a slot level the character lacks is refused', noSlot.content[0]?.text);

  const athletics = await call('roll_check', { creatureId: heroId, variableName: 'athletics', dc: 12 });
  check(athletics.status === 'done' && athletics.log.includes('Strength (Athletics): DC **12**'), 'roll_check rolls a skill check against a DC', athletics);

  const hp = sheet?.hitPoints?.[0];
  await call('adjust_attribute', { creatureId: heroId, propertyId: hp.id, change: 'damage', amount: 5 });
  const hurt = await eventually(async () => (await call('get_character', { creatureId: heroId })).hitPoints[0].current === 7);
  await call('adjust_attribute', { creatureId: heroId, propertyId: hp.id, change: 'heal', amount: 2 });
  const healed = await eventually(async () => (await call('get_character', { creatureId: heroId })).hitPoints[0].current === 9);
  check(!!hurt && !!healed, 'adjust_attribute damages and heals');
  const rest = await call('rest', { creatureId: heroId, type: 'long' });
  const slotBack = await eventually(async () => (await call('list_spells', { creatureId: heroId })).spellSlots[0]?.current === 2);
  check(rest.status === 'done' && !!slotBack, 'a long rest resets the spell slot');

  // Changing
  const arrows = (await call('find_properties', { creatureId: heroId, type: 'item' })).properties.find((p) => p.name === 'E2E arrows');
  await call('adjust_quantity', { propertyId: arrows.id, change: 'remove', amount: 3 });
  const equipped = await callSafe('equip_item', { propertyId: arrows.id, equipped: true });
  const arrowsAfter = await eventually(async () => {
    const a = (await call('find_properties', { creatureId: heroId, query: 'arrows' })).properties[0];
    return a?.quantity === 17 && a.equipped && a.under === 'Equipment' ? a : undefined;
  });
  check(!equipped.error && !!arrowsAfter, 'adjust_quantity changes the item and equip_item moves it into Equipment',
    { equipped, arrows: await callSafe('find_properties', { creatureId: heroId, query: 'arrows' }) });
  const unequipped = await callSafe('equip_item', { propertyId: arrows.id, equipped: false });
  const carried = await eventually(async () => {
    const a = (await call('find_properties', { creatureId: heroId, query: 'arrows' })).properties[0];
    return a && !a.equipped && a.under === 'Carried';
  });
  check(!unequipped.error && !!carried, 'equip_item unequips into Carried', unequipped);

  const rage = sheet.toggles.find((t) => t.name === 'Rage');
  await call('flip_toggle', { propertyId: rage.id });
  const rageOff = await eventually(async () => (await call('get_character', { creatureId: heroId })).toggles?.find((t) => t.id === rage.id)?.on === false);
  check(!!rageOff, 'flip_toggle switches the toggle off');

  await call('update_property', { propertyId: sword.id, path: 'name', value: 'E2E greatsword' });
  await call('update_property', { propertyId: hp.id, path: 'baseValue.calculation', value: '20' });
  const edited = await eventually(async () => {
    const s = await call('get_character', { creatureId: heroId });
    const a = await call('list_actions', { creatureId: heroId });
    return s.hitPoints[0].max === 20 && a.some((x) => x.name === 'E2E greatsword');
  });
  check(!!edited, 'update_property renames an action and changes a calculation', !edited && {
    hitPoints: (await callSafe('get_character', { creatureId: heroId })).hitPoints,
    hp: await callSafe('get_property', { creatureId: heroId, propertyId: hp.id }),
    actions: (await callSafe('list_actions', { creatureId: heroId })).map?.((x) => x.name),
  });

  await call('update_character', { creatureId: heroId, field: 'name', value: 'E2E hero renamed' });
  const renamed = await eventually(async () => (await call('list_characters')).some((c) => c.id === heroId && c.name === 'E2E hero renamed'));
  check(!!renamed, 'update_character renames the character');

  await call('remove_property', { propertyId: arrows.id });
  const gone = await eventually(async () => (await call('find_properties', { creatureId: heroId, query: 'arrows' })).total === 0);
  await call('remove_property', { propertyId: arrows.id, restore: true });
  const back = await eventually(async () => (await call('find_properties', { creatureId: heroId, query: 'arrows' })).total === 1);
  check(!!gone && !!back, 'remove_property removes and restores');

  const log = await call('get_log', { creatureId: heroId, limit: 20 });
  check(log.some((entry) => entry.actionId === attack.actionId), 'get_log includes the attack', log.map((e) => e.lines));

  // Sharing: the DM gets the character, then owns it; the bot keeps write access
  await call('share_character', { creatureId: heroId, username: state.dm.username, access: 'writer' });
  const dm = new DDP(state.url);
  await dm.connect();
  await dm.login(state.dm.username, state.dm.password);
  const dmSees = async () => {
    const sub = await dm.sub('characterList', []);
    const seen = dm.col('creatures').has(heroId);
    await dm.unsub(sub.id);
    return seen;
  };
  check(await dmSees(), 'share_character gives another user access');
  const dmSearch = await dm.call('libraryNodes.searchHeadless', [{ searchTerm: 'E2E' }]);
  check(!dmSearch.error && Array.isArray(dmSearch.result) && dmSearch.result.length === 0,
    'library search for an account with no libraries is empty, not an error', dmSearch);
  await call('share_character', { creatureId: heroId, username: state.dm.username, access: 'owner' });
  const entry = await eventually(async () => (await call('list_characters')).find((c) => c.id === heroId && c.access === 'writer'));
  check(!!entry, 'share_character owner hands the character over and keeps write access');
  dm.close();

  const unknownUser = await raw('share_character', { creatureId: heroId, username: 'nobody-here', access: 'reader' });
  check(unknownUser.isError, 'sharing with an unknown user is an error');
  const tooShort = await callSafe('get_character', { creatureId: 'short' });
  check(!!tooShort.error, 'a malformed id is refused before reaching DiceCloud');
  await client.close();

  // Read-only server
  const readOnly = await connect(MCP_READONLY_URL, MCP_TOKEN);
  const roTools = (await readOnly.listTools()).tools.map((t) => t.name);
  check(roTools.length === 11 && roTools.includes('get_character') && !roTools.includes('use_action'),
    'a read-only server lists only the 11 reading tools', roTools);
  const roCall = await readOnly.callTool({ name: 'rest', arguments: { creatureId: heroId, type: 'long' } }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
  check(roCall.isError === true, 'a read-only server refuses a tool that changes something');
  await readOnly.close();

  if (failures.length) {
    console.error(`\n${failures.length} check(s) failed`);
    process.exit(1);
  }
  console.log('\nALL CHECKS PASSED');
}

const [step, ...rest] = process.argv.slice(2);
if (step === 'prepare') await prepare(rest[0], rest[1]);
else if (step === 'check') await run(rest[0]);
else {
  console.error('usage: node e2e.mjs prepare <ws url> <state file> | check <state file>');
  process.exit(2);
}
process.exit(0);
