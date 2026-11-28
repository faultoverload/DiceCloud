import { ValidatedMethod } from 'meteor/mdg:validated-method';
import { RateLimiterMixin } from 'ddp-rate-limiter-mixin';
import { Random } from 'meteor/random';
import { EJSON } from 'meteor/ejson';
import SimpleSchema from 'simpl-schema';
import { assertEditPermission } from '/imports/api/sharing/sharingPermissions';
import {
  getCreature, getSingleProperty, getPropertiesOfType, getVariables,
} from '/imports/api/engine/loadCreatures';
import computeCreature from '/imports/api/engine/computeCreature';
import VERSION from '/imports/constants/VERSION';
import applyAction from '/imports/api/engine/action/functions/applyAction';
import writeActionResults from '/imports/api/engine/action/functions/writeActionResults';
import mutationToLogUpdates from '/imports/api/engine/action/functions/mutationToLogUpdates';
import getPropertyTitle from '/imports/api/utility/getPropertyTitle';
import { EngineAction } from '/imports/api/engine/action/EngineActions';
import Task from '/imports/api/engine/action/tasks/Task';
import getHeadlessInputProvider, { HeadlessInput, NeedsInput } from './headlessInputProvider';

/**
 * actions.runHeadless: do what a button on the character sheet does, in one call, for clients
 * that cannot run the engine themselves (scripts, bots, the MCP sidecar).
 *
 * The web client applies an action locally first to collect the user's answers, then sends them
 * to actions.runAction to be replayed in order. Here the server applies the action itself and
 * answers its questions from the arguments: `advantage` for every advantage or check prompt,
 * `choices` for choice branches in the order they come up, `targetIds` for targets. Dice are
 * rolled on the server with the same deterministic roller as runAction.
 *
 * If the action reaches a choice that was not answered, nothing is written and the method returns
 * { status: 'needs-input', ... } describing the options; call again with the answer added to
 * `choices`. Dice are rolled afresh on every call.
 */

const kinds = ['action', 'castSpell', 'check', 'damage', 'rest'] as const;
type Kind = typeof kinds[number];

type RunHeadlessArgs = HeadlessInput & {
  creatureId: string;
  kind: Kind;
  propertyId?: string;
  // castSpell
  slotId?: string;
  slotLevel?: number;
  ritual?: boolean;
  withoutSpellSlot?: boolean;
  // check
  variableName?: string;
  dc?: number | null;
  // damage
  operation?: 'increment' | 'set';
  value?: number;
  // rest
  restType?: 'shortRest' | 'longRest';
};

const RunHeadlessSchema = new SimpleSchema({
  creatureId: { type: String, regEx: SimpleSchema.RegEx.Id },
  kind: { type: String, allowedValues: kinds as unknown as string[] },
  propertyId: { type: String, regEx: SimpleSchema.RegEx.Id, optional: true },
  slotId: { type: String, regEx: SimpleSchema.RegEx.Id, optional: true },
  slotLevel: { type: SimpleSchema.Integer, min: 1, max: 9, optional: true },
  ritual: { type: Boolean, optional: true },
  withoutSpellSlot: { type: Boolean, optional: true },
  variableName: { type: String, max: 64, optional: true },
  dc: { type: Number, optional: true },
  operation: { type: String, allowedValues: ['increment', 'set'], optional: true },
  value: { type: Number, optional: true },
  restType: { type: String, allowedValues: ['shortRest', 'longRest'], optional: true },
  targetIds: { type: Array, optional: true, maxCount: 32 },
  'targetIds.$': { type: String, regEx: SimpleSchema.RegEx.Id },
  advantage: { type: SimpleSchema.Integer, allowedValues: [-1, 0, 1], optional: true },
  choices: { type: Array, optional: true, maxCount: 32 },
  'choices.$': { type: Array },
  'choices.$.$': { type: String, regEx: SimpleSchema.RegEx.Id },
});

function fail(reason: string, error = 'invalid-request'): never {
  throw new Meteor.Error(error, reason);
}

/**
 * A live, non-removed property of this creature, of the given type. Returns a copy: the engine
 * writes calculation results into the task's property, and this one comes from the server's
 * creature cache (runAction gets a fresh copy from the database instead).
 */
function getOwnProperty(creatureId: string, propertyId: string | undefined, type: string) {
  if (!propertyId) fail(`propertyId is required for this kind of action`);
  const prop = getSingleProperty(creatureId, propertyId);
  if (!prop || prop.removed || prop.root?.id !== creatureId) {
    fail(`Property ${propertyId} was not found on this creature`, 'not-found');
  }
  if (prop.type !== type) {
    fail(`Property ${propertyId} is a ${prop.type}, not a ${type}`);
  }
  return EJSON.clone(prop);
}

/**
 * Stricter than actions.insertAction, which lets two creatures that are both on no tabletop
 * target each other: here a creature can always target itself, and others only on its tabletop.
 */
function assertTargetsShareTabletop(creature: any, targetIds: string[] | undefined) {
  for (const targetId of targetIds || []) {
    if (targetId === creature._id) continue;
    const target = getCreature(targetId);
    if (!target) fail(`Target creature ${targetId} does not exist`, 'not-found');
    if (!creature.tabletopId || target.tabletopId !== creature.tabletopId) {
      fail('Targets must share a tabletop with the acting creature', 'permission-denied');
    }
  }
}

function spellSlotsOf(creatureId: string) {
  return getPropertiesOfType(creatureId, 'attribute').filter((att: any) =>
    att.attributeType === 'spellSlot' && !att.removed && !att.inactive && !att.overridden
  );
}

const slotLevelOf = (slot: any) => Number(slot.spellSlotLevel?.value) || 0;

function buildCastSpellTask(creatureId: string, args: RunHeadlessArgs): Task {
  const spell: any = getOwnProperty(creatureId, args.propertyId, 'spell');
  // The same spells the sheet's cast dialog offers
  if (spell.inactive || !(spell.prepared || spell.alwaysPrepared)) {
    fail(`${getPropertyTitle(spell)} is not prepared`);
  }
  const spellLevel = spell.level || 0;
  const noSlotNeeded = !spellLevel || spell.castWithoutSpellSlots;
  let slotId: string | undefined;
  let ritual = false;
  let withoutSpellSlot = false;

  if (args.ritual) {
    if (!spell.ritual) fail(`${getPropertyTitle(spell)} can't be cast as a ritual`);
    ritual = true;
  } else if (args.withoutSpellSlot) {
    if (!noSlotNeeded) fail(`${getPropertyTitle(spell)} needs a spell slot`);
    withoutSpellSlot = true;
  } else if (args.slotId) {
    const slot = spellSlotsOf(creatureId).find(s => s._id === args.slotId);
    if (!slot) fail(`${args.slotId} is not one of this creature's spell slots`, 'not-found');
    if (slotLevelOf(slot) < spellLevel) fail(`A level ${slotLevelOf(slot)} slot is too low for a level ${spellLevel} spell`);
    slotId = slot._id;
  } else if (args.slotLevel) {
    if (args.slotLevel < spellLevel) fail(`A level ${args.slotLevel} slot is too low for a level ${spellLevel} spell`);
    const slot = spellSlotsOf(creatureId).find(s => slotLevelOf(s) === args.slotLevel && s.value > 0);
    if (!slot) fail(`No level ${args.slotLevel} spell slot left`, 'no-spell-slot');
    slotId = slot._id;
  } else if (noSlotNeeded) {
    withoutSpellSlot = true;
  } else {
    // Default: the lowest slot that is high enough and not used up
    const slot = spellSlotsOf(creatureId)
      .filter(s => slotLevelOf(s) >= spellLevel && s.value > 0)
      .sort((a, b) => slotLevelOf(a) - slotLevelOf(b))[0];
    if (!slot) fail(`No spell slot of level ${spellLevel} or higher left`, 'no-spell-slot');
    slotId = slot._id;
  }
  return {
    subtaskFn: 'castSpell',
    prop: spell,
    targetIds: args.targetIds || [],
    params: { slotId, ritual, withoutSpellSlot },
  };
}

function buildCheckTask(creatureId: string, args: RunHeadlessArgs): Task {
  if (!args.variableName) fail('variableName is required for a check');
  // The variable points at whichever property with that name won out on the sheet
  const variables = getVariables(creatureId) || {};
  const propId = variables[args.variableName]?._propId;
  const prop: any = propId && getSingleProperty(creatureId, propId);
  if (!prop) fail(`This creature has no skill, save or ability called ${args.variableName}`, 'not-found');
  // The same task the skill and ability buttons on the sheet build
  if (prop.type === 'skill') {
    return {
      subtaskFn: 'check',
      targetIds: [creatureId],
      advantage: prop.advantage || 0,
      skillVariableName: prop.variableName,
      abilityVariableName: prop.ability,
      dc: args.dc ?? null,
    };
  }
  if (prop.type === 'attribute' && prop.attributeType === 'ability') {
    return {
      subtaskFn: 'check',
      targetIds: [creatureId],
      advantage: prop.advantage || 0,
      skillVariableName: undefined,
      abilityVariableName: prop.variableName,
      dc: args.dc ?? null,
    };
  }
  fail(`${args.variableName} is not a skill, save or ability`);
}

function buildTask(creatureId: string, args: RunHeadlessArgs): Task {
  switch (args.kind) {
    case 'action': {
      const prop: any = getOwnProperty(creatureId, args.propertyId, 'action');
      if (prop.inactive) fail(`${getPropertyTitle(prop)} is inactive on the sheet`);
      return { prop, targetIds: args.targetIds || [] };
    }
    case 'castSpell':
      return buildCastSpellTask(creatureId, args);
    case 'check':
      return buildCheckTask(creatureId, args);
    case 'damage': {
      const prop: any = getOwnProperty(creatureId, args.propertyId, 'attribute');
      if (!args.operation || args.value === undefined) fail('operation and value are required to adjust an attribute');
      return {
        subtaskFn: 'damageProp',
        targetIds: [creatureId],
        params: {
          title: getPropertyTitle(prop),
          operation: args.operation,
          value: args.value,
          targetProp: prop,
        },
      };
    }
    case 'rest':
      if (!args.restType) fail('restType is required for a rest');
      return { subtaskFn: 'reset', targetIds: [creatureId], eventName: args.restType };
  }
}

export const runHeadlessAction = new ValidatedMethod({
  name: 'actions.runHeadless',
  validate: RunHeadlessSchema.validator({ clean: true }),
  mixins: [RateLimiterMixin],
  rateLimit: {
    numRequests: 10,
    timeInterval: 5000,
  },
  run: async function (args: RunHeadlessArgs) {
    if (Meteor.isClient) return;
    const { creatureId } = args;
    const creature = getCreature(creatureId);
    assertEditPermission(creature, this.userId);
    if (args.kind === 'action' || args.kind === 'castSpell') {
      assertTargetsShareTabletop(creature, args.targetIds);
    } else if (args.targetIds?.length) {
      fail(`targetIds can't be used with ${args.kind}`);
    }

    // Values on the sheet are only trustworthy once the creature has been computed with this version
    if (creature.computeVersion !== VERSION) {
      await computeCreature(creatureId);
    }

    const task = buildTask(creatureId, args);
    const action: EngineAction = {
      _id: Random.id(),
      creatureId,
      tabletopId: creature.tabletopId,
      task,
      results: [],
      taskCount: 0,
    };
    const userInput = getHeadlessInputProvider(action._id as string, {
      advantage: args.advantage as HeadlessInput['advantage'],
      choices: args.choices,
      targetIds: args.targetIds,
    });

    try {
      await applyAction(action, userInput);
    } catch (e) {
      if (e instanceof NeedsInput) {
        return { status: 'needs-input', ...e.request };
      }
      if (typeof e === 'string') throw new Meteor.Error('action-failed', e);
      throw e;
    }

    const log = action.results.flatMap(result => result.mutations.flatMap(mutationToLogUpdates));
    await writeActionResults(action);
    return { status: 'done', actionId: action._id, log };
  },
});
