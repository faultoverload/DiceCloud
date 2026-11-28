import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  actionList, characterListEntry, characterSummary, compact, fillerEntry, findProperties,
  logLines, propertyDetail, recentLog, resolveVariable, slotList, spellList, text,
} from '../../src/summarize.mjs';

const C = 'creature000000001';
let left = 0;
const prop = (fields) => ({ root: { id: C, collection: 'creatures' }, left: ++left, right: 1000 - left, ...fields });

const props = [
  prop({ _id: 'str', type: 'attribute', attributeType: 'ability', name: 'Strength', variableName: 'strength', value: 16, modifier: 3 }),
  prop({ _id: 'strOld', type: 'attribute', attributeType: 'ability', name: 'Strength', variableName: 'strength', value: 10, modifier: 0, overridden: true }),
  prop({ _id: 'dex', type: 'attribute', attributeType: 'ability', name: 'Dexterity', variableName: 'dexterity', value: 12, modifier: 1 }),
  prop({ _id: 'hp', type: 'attribute', attributeType: 'healthBar', name: 'Hit Points', variableName: 'hitPoints', value: 20, total: 27, damage: 7 }),
  prop({ _id: 'ac', type: 'attribute', attributeType: 'stat', name: 'Armor Class', variableName: 'armor', value: 16 }),
  prop({ _id: 'ki', type: 'attribute', attributeType: 'resource', name: 'Ki', variableName: 'ki', value: 2, total: 4 }),
  prop({ _id: 'slot1', type: 'attribute', attributeType: 'spellSlot', name: '1st level', variableName: 'slotLevel1', value: 1, total: 3, spellSlotLevel: { calculation: '1', value: 1 } }),
  prop({ _id: 'slot2', type: 'attribute', attributeType: 'spellSlot', name: '2nd level', variableName: 'slotLevel2', value: 0, total: 2, spellSlotLevel: { calculation: '2', value: 2 } }),
  prop({ _id: 'hd', type: 'attribute', attributeType: 'hitDice', name: 'd10 hit dice', value: 3, total: 3, hitDiceSize: 'd10' }),
  prop({ _id: 'ath', type: 'skill', skillType: 'skill', name: 'Athletics', variableName: 'athletics', value: 5, proficiency: 1, passiveBonus: 0 }),
  prop({ _id: 'ste', type: 'skill', skillType: 'skill', name: 'Stealth', variableName: 'stealth', value: 1, proficiency: 0, advantage: -1 }),
  prop({ _id: 'strSave', type: 'skill', skillType: 'save', name: 'Strength Save', variableName: 'strengthSave', value: 5, proficiency: 1 }),
  prop({ _id: 'fighter', type: 'class', name: 'Fighter', variableName: 'fighter', level: 3 }),
  prop({ _id: 'raging', type: 'buff', name: 'Raging' }),
  prop({ _id: 'templateBuff', type: 'buff', name: 'Inside an action', inactive: true }),
  prop({ _id: 'rage', type: 'toggle', name: 'Rage', showUI: true, enabled: true }),
  prop({ _id: 'hidden', type: 'toggle', name: 'Internal', enabled: true }),
  prop({ _id: 'sword', type: 'action', actionType: 'attack', name: 'Longsword', attackRoll: { calculation: 'strength.modifier + 2', value: 5 },
    target: 'singleTarget', summary: { text: 'Hit: {1d8 + 3}', value: 'Hit: 1d8 + 3' } }),
  prop({ _id: 'surge', type: 'action', actionType: 'free', name: 'Action Surge', uses: { calculation: '1', value: 1 }, usesLeft: 0, insufficientResources: true }),
  prop({ _id: 'flurry', type: 'action', actionType: 'bonus', name: 'Flurry', resources: { attributesConsumed: [{ statName: 'Ki', quantity: { value: 1 }, available: 2 }] } }),
  prop({ _id: 'bowAttack', type: 'action', actionType: 'attack', name: 'Unequipped bow', inactive: true }),
  prop({ _id: 'list', type: 'spellList', name: 'Wizard spells' }),
  prop({ _id: 'bolt', type: 'spell', name: 'Fire Bolt', level: 0, alwaysPrepared: true, parentId: 'list' }),
  prop({ _id: 'shield', type: 'spell', name: 'Shield', level: 1, prepared: true, castingTime: 'reaction', parentId: 'list' }),
  prop({ _id: 'sleep', type: 'spell', name: 'Sleep', level: 1, inactive: true, parentId: 'list' }),
  prop({ _id: 'raceSlot', type: 'propertySlot', name: 'Race', slotType: 'folder', slotTags: ['race'], quantityExpected: { value: 1 }, totalFilled: 1, spaceLeft: 0 }),
  prop({ _id: 'elf', type: 'folder', name: 'Elf', parentId: 'raceSlot' }),
  prop({ _id: 'gone', type: 'feature', name: 'Removed feature', removed: true }),
  prop({ _id: 'arrows', type: 'item', name: 'Arrows', quantity: 20, equipped: false }),
];
const variables = {
  _creatureId: C,
  strength: { _propId: 'str' },
  level: { value: 3 },
  proficiencyBonus: { value: 2 },
};
const sheet = { creature: { _id: C, name: 'Brakka', alignment: 'CG', type: 'pc' }, props, variables, logs: [] };

test('compact drops empty values but keeps zero and false', () => {
  assert.deepEqual(compact({ a: undefined, b: null, c: [], d: 0, e: false, f: 'x' }), { d: 0, e: false, f: 'x' });
});

test('text prefers the computed text and shortens long text', () => {
  assert.equal(text({ text: 'Hit: {1d8}', value: 'Hit: 1d8' }), 'Hit: 1d8');
  assert.equal(text({ text: 'only text' }), 'only text');
  assert.equal(text({ text: '   ' }), undefined);
  assert.equal(text('x'.repeat(400)).length, 301);
});

test('the character summary uses the winning property for each variable and skips switched-off ones', () => {
  const s = characterSummary(sheet);
  assert.equal(s.name, 'Brakka');
  assert.equal(s.level, 3);
  assert.deepEqual(s.abilities.map((a) => [a.variableName, a.score, a.modifier]), [['strength', 16, 3], ['dexterity', 12, 1]]);
  assert.deepEqual(s.savingThrows, [{ id: 'strSave', name: 'Strength Save', variableName: 'strengthSave', bonus: 5, proficiency: 'proficient' }]);
  const athletics = s.skills.find((k) => k.variableName === 'athletics');
  assert.equal(athletics.passive, 15);
  assert.equal(athletics.proficiency, 'proficient');
  assert.equal(s.skills.find((k) => k.variableName === 'stealth').advantage, 'disadvantage');
  assert.deepEqual(s.hitPoints, [{ id: 'hp', name: 'Hit Points', variableName: 'hitPoints', current: 20, max: 27 }]);
  assert.deepEqual(s.stats.map((x) => [x.variableName, x.value]), [['armor', 16]]);
  assert.deepEqual(s.resources.map((x) => [x.name, x.current, x.max]), [['Ki', 2, 4]]);
  assert.deepEqual(s.spellSlots.map((x) => [x.level, x.current, x.max]), [[1, 1, 3], [2, 0, 2]]);
  assert.deepEqual(s.hitDice.map((x) => [x.die, x.current]), [['d10', 3]]);
  assert.deepEqual(s.classes, [{ id: 'fighter', name: 'Fighter', variableName: 'fighter', level: 3 }]);
  assert.deepEqual(s.conditions, [{ id: 'raging', name: 'Raging' }]);
  assert.deepEqual(s.toggles, [{ id: 'rage', name: 'Rage', on: true }]);
});

test('variables resolve to their property or their own value', () => {
  assert.equal(resolveVariable('strength', sheet).property._id, 'str');
  assert.deepEqual(resolveVariable('proficiencyBonus', sheet), { value: 2 });
  assert.equal(resolveVariable('nothing', sheet), undefined);
});

test('actions list attack bonus, uses, resources and why one cannot be used', () => {
  const actions = actionList(sheet);
  const byName = Object.fromEntries(actions.map((a) => [a.name, a]));
  assert.equal(byName.Longsword.attackBonus, 5);
  assert.equal(byName.Longsword.summary, 'Hit: 1d8 + 3');
  assert.equal(byName['Action Surge'].usesLeft, 0);
  assert.equal(byName['Action Surge'].cannotUse, 'not enough resources');
  assert.deepEqual(byName.Flurry.resources, ['1 Ki (2 left)']);
  assert.equal(byName['Unequipped bow'].cannotUse, 'inactive on the sheet');
});

test('spells say whether they can be cast, and slots are listed by level', () => {
  const { spells, spellSlots } = spellList(sheet);
  const byName = Object.fromEntries(spells.map((s) => [s.name, s]));
  assert.equal(byName['Fire Bolt'].prepared, 'always');
  assert.equal(byName['Fire Bolt'].castable, true);
  assert.equal(byName.Shield.castable, true);
  assert.equal(byName.Shield.spellList, 'Wizard spells');
  assert.equal(byName.Sleep.castable, false);
  assert.deepEqual(spells.map((s) => s.level), [0, 1, 1]);
  assert.deepEqual(spellSlots.map((s) => s.level), [1, 2]);
});

test('slots show what fills them and classes their level', () => {
  const slots = slotList(sheet);
  const race = slots.find((s) => s.name === 'Race');
  assert.deepEqual([race.kind, race.accepts, race.expected, race.filled, race.spaceLeft], ['slot', 'folder', 1, 1, 0]);
  assert.deepEqual(race.contains, ['Elf']);
  assert.equal(slots.find((s) => s.kind === 'class').level, 3);
});

test('find matches name or variable name, by type, and leaves out removed and inactive properties', () => {
  assert.deepEqual(findProperties(sheet, { query: 'STR' }).properties.map((p) => p.id), ['str', 'strSave']);
  assert.deepEqual(findProperties(sheet, { type: 'item' }).properties, [{ id: 'arrows', type: 'item', name: 'Arrows', quantity: 20, equipped: false }]);
  assert.equal(findProperties(sheet, { query: 'removed' }).total, 0);
  assert.equal(findProperties(sheet, { query: 'sleep' }).total, 0);
  assert.equal(findProperties(sheet, { query: 'sleep', includeInactive: true }).total, 1);
  assert.equal(findProperties(sheet, { query: 'Wizard' }).properties[0].type, 'spellList');
  assert.equal(findProperties(sheet, { type: 'spell' }).properties.find((p) => p.id === 'shield').under, 'Wizard spells');
  assert.equal(findProperties(sheet, { limit: 2 }).properties.length, 2);
});

test('property detail drops the engine\'s working data, keeping values', () => {
  const detail = propertyDetail({
    _id: 'x', type: 'attribute', name: 'HP', left: 3, right: 4, dirty: true, root: { id: C },
    baseValue: { calculation: '10', value: 10, parseNode: { big: true }, valueNode: {}, effectIds: ['e'] },
  });
  assert.deepEqual(detail, { _id: 'x', type: 'attribute', name: 'HP', baseValue: { calculation: '10', value: 10 }, creatureId: C });
});

test('logs: newest first, silenced entries left out', () => {
  const logs = [
    { date: { $date: Date.UTC(2026, 0, 1) }, content: [{ name: 'Old', value: '1' }] },
    { date: { $date: Date.UTC(2026, 0, 2) }, actionId: 'a', content: [{ name: 'To hit', value: '1d20 [12] + 5\n**17**' }, { name: 'Quiet', silenced: true }] },
  ];
  const recent = recentLog({ logs });
  assert.equal(recent[0].actionId, 'a');
  assert.deepEqual(recent[0].lines, ['To hit: 1d20 [12] + 5\n**17**']);
  assert.equal(recent[1].date, '2026-01-01T00:00:00.000Z');
  assert.equal(recentLog({ logs }, 1).length, 1);
  assert.deepEqual(logLines([{ value: 'value only' }, {}]), ['value only']);
});

test('character list says what access this account has', () => {
  assert.equal(characterListEntry({ _id: 'a', name: 'A', owner: 'me' }, 'me').access, 'owner');
  assert.equal(characterListEntry({ _id: 'a', name: 'A', owner: 'x', writers: ['me'] }, 'me').access, 'writer');
  assert.equal(characterListEntry({ _id: 'a', name: 'A', owner: 'x', readers: ['me'] }, 'me').access, 'reader');
});

test('slot fillers that are references show what they point at', () => {
  const names = new Map([['lib', 'SRD']]);
  assert.deepEqual(
    fillerEntry({ _id: 'n', type: 'reference', root: { id: 'lib' }, cache: { node: { name: 'Elf', type: 'folder' } }, libraryTags: ['race'] }, names),
    { id: 'n', name: 'Elf', type: 'folder', tags: ['race'], library: 'SRD' },
  );
});
