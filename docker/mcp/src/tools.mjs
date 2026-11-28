// The MCP tools. Each tool is a thin layer over a DiceCloud method or publication; the shaping of
// results is in summarize.mjs.
import { z } from 'zod';
import { DiceCloudError } from './dicecloud.mjs';
import {
  actionList, characterListEntry, characterSummary, compact, fillerEntry, findProperties,
  logLines, propertyDetail, recentLog, resolveVariable, slotList, spellList,
} from './summarize.mjs';

export const INSTRUCTIONS = `Reads and changes characters on a self-hosted DiceCloud (D&D 5e character sheets), and runs their actions the way the sheet's buttons do.

- Start with list_characters to get ids. This account sees the characters it owns and the ones shared with it.
- Property ids (actions, spells, attributes, items, slots) come from get_character, list_actions, list_spells, list_slots and find_properties.
- Dice are rolled by the DiceCloud server and every roll is written to the character's log, where players see it on the sheet.
- use_action and cast_spell may stop at a choice: the result has status "needs-input" with the options. Call the same tool again with the chosen option ids appended to "choices". Nothing is written until the action completes, and the dice are rolled again on the next call.
- To build a character: create_character, then list_slots, list_slot_fillers for a slot, and insert_from_library with the slot as parentPropertyId.`;

const id = z.string().regex(/^[A-Za-z0-9]{17}$/, 'a 17-character DiceCloud id');
const creatureId = id.describe('Character id, from list_characters');
const advantage = z.enum(['advantage', 'disadvantage', 'normal']).optional()
  .describe('Roll with advantage or disadvantage. Leave out to use what the sheet says.');
const choices = z.array(z.array(id)).max(32).optional()
  .describe('Answers to the choice prompts in the order they come up, one list of option ids per prompt. '
    + 'Only needed after a result with status "needs-input".');
const targetIds = z.array(id).max(32).optional()
  .describe('Creatures to target: this character, or creatures on its tabletop');

const advantageValue = { advantage: 1, disadvantage: -1, normal: 0 };

const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const failure = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });

/** Result of actions.runHeadless, for a reader */
function actionOutcome(result, previousChoices = []) {
  if (result?.status === 'needs-input') {
    const range = result.max === -1 ? `at least ${result.min}`
      : result.min === result.max ? `exactly ${result.min}` : `${result.min} to ${result.max}`;
    return {
      status: 'needs-input',
      question: `Choose ${range} of these options (choice ${result.index})`,
      options: result.options.map((o) => compact({ id: o._id, name: o.name, type: o.type, summary: o.summary })),
      howToAnswer: `Call again with the same arguments and choices set to ${JSON.stringify(previousChoices)} `
        + 'plus one more list holding the chosen option ids. Nothing has been rolled or written yet.',
    };
  }
  return { status: 'done', actionId: result?.actionId, log: logLines(result?.log) };
}

/** Splits "a.b.0.c" into ['a', 'b', 0, 'c']; arrays pass through */
export function propertyPath(path) {
  const parts = Array.isArray(path) ? path : String(path).split('.');
  return parts.map((part) => (typeof part === 'string' && /^\d+$/.test(part) ? Number(part) : part));
}

/**
 * Every tool: name, MCP config, whether it changes anything, and the handler. Handlers get the
 * DiceCloud client and the validated arguments, and return a value to send back as JSON.
 */
export function toolDefinitions() {
  const read = { readOnlyHint: true, openWorldHint: false };
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const roll = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  return [
    // ── reading ──────────────────────────────────────────────────────────────
    {
      name: 'list_characters',
      writes: false,
      config: {
        title: 'List characters',
        description: 'Characters this account owns or that are shared with it, with ids and the access it has.',
        inputSchema: {},
        annotations: read,
      },
      async run(dc) {
        const { userId, creatures } = await dc.characters();
        return creatures.map((c) => characterListEntry(c, userId)).sort((a, b) => a.name?.localeCompare(b.name));
      },
    },
    {
      name: 'get_character',
      writes: false,
      config: {
        title: 'Character summary',
        description: 'The front of the sheet: level and classes, ability scores and modifiers, saving throws, skills with '
          + 'passive scores, hit points, stats such as armor class and speed, resources, spell slots, hit dice, '
          + 'conditions and toggles. Values are as computed by DiceCloud.',
        inputSchema: { creatureId },
        annotations: read,
      },
      async run(dc, args) {
        return characterSummary(await dc.creature(args.creatureId));
      },
    },
    {
      name: 'get_stats',
      writes: false,
      config: {
        title: 'Look up variables',
        description: 'Looks up variables by name, as used in DiceCloud calculations: strength, dexterityMod, armor, '
          + 'proficiencyBonus, hitPoints, perception, level, speed, and so on. Returns the property behind each one.',
        inputSchema: { creatureId, names: z.array(z.string().min(1).max(64)).min(1).max(30) },
        annotations: read,
      },
      async run(dc, args) {
        const sheet = await dc.creature(args.creatureId);
        const out = {};
        for (const name of args.names) {
          const found = resolveVariable(name, sheet);
          if (!found) out[name] = null;
          else if (found.property) {
            const p = found.property;
            out[name] = compact({
              propertyId: p._id, type: p.type, name: p.name, value: p.value, total: p.total,
              modifier: p.modifier, proficiency: p.proficiency, level: p.level,
            });
          } else out[name] = found.value;
        }
        return out;
      },
    },
    {
      name: 'list_actions',
      writes: false,
      config: {
        title: 'List actions and attacks',
        description: 'Actions, attacks, bonus actions and reactions on the sheet, with attack bonus, uses left, '
          + 'resources they consume and whether they can be used now. Use the id with use_action.',
        inputSchema: { creatureId },
        annotations: read,
      },
      async run(dc, args) {
        return actionList(await dc.creature(args.creatureId));
      },
    },
    {
      name: 'list_spells',
      writes: false,
      config: {
        title: 'List spells and spell slots',
        description: 'Spells on the sheet with level, whether they are prepared and castable, casting details, and '
          + 'the spell slots left. Use the id with cast_spell.',
        inputSchema: { creatureId },
        annotations: read,
      },
      async run(dc, args) {
        return spellList(await dc.creature(args.creatureId));
      },
    },
    {
      name: 'find_properties',
      writes: false,
      config: {
        title: 'Find properties',
        description: 'Searches the properties on a sheet by name or variable name, optionally by type (attribute, '
          + 'skill, action, spell, item, feature, buff, toggle, propertySlot, class, note, ...). Returns ids for '
          + 'get_property, update_property and the other tools.',
        inputSchema: {
          creatureId,
          query: z.string().max(100).optional().describe('Part of the name or variable name, any case'),
          type: z.string().max(32).optional(),
          includeInactive: z.boolean().optional().describe('Also list properties that are switched off on the sheet'),
          limit: z.number().int().min(1).max(200).optional(),
        },
        annotations: read,
      },
      async run(dc, args) {
        return findProperties(await dc.creature(args.creatureId), args);
      },
    },
    {
      name: 'get_property',
      writes: false,
      config: {
        title: 'Property details',
        description: 'Everything about one property: its fields, computed values, description and the calculations '
          + 'behind them. Field names here are the paths update_property takes.',
        inputSchema: { creatureId, propertyId: id },
        annotations: read,
      },
      async run(dc, args) {
        const { props } = await dc.creature(args.creatureId);
        const prop = props.find((p) => p._id === args.propertyId);
        if (!prop) throw new DiceCloudError('not-found', `No property ${args.propertyId} on this character`);
        return propertyDetail(prop);
      },
    },
    {
      name: 'get_log',
      writes: false,
      config: {
        title: 'Recent rolls and events',
        description: 'The newest entries of the character log, the same list the sheet shows: rolls, damage, casting.',
        inputSchema: { creatureId, limit: z.number().int().min(1).max(20).optional() },
        annotations: read,
      },
      async run(dc, args) {
        return recentLog(await dc.creature(args.creatureId), args.limit ?? 10);
      },
    },
    {
      name: 'list_slots',
      writes: false,
      config: {
        title: 'List slots to fill',
        description: 'Slots on the sheet (ruleset, race, background, feats, ...) and classes, with what fills them and '
          + 'how much room is left. The next step in building a character is list_slot_fillers for one of them.',
        inputSchema: { creatureId },
        annotations: read,
      },
      async run(dc, args) {
        return slotList(await dc.creature(args.creatureId));
      },
    },
    {
      name: 'list_slot_fillers',
      writes: false,
      config: {
        title: 'Options for a slot',
        description: 'Library content that can go in a slot, or the next levels for a class, from the libraries this '
          + 'character may use. Insert one with insert_from_library, using the slot as parentPropertyId.',
        inputSchema: {
          creatureId,
          slotId: id.describe('A slot or class id from list_slots'),
          query: z.string().max(100).optional().describe('Filter by name (slots only)'),
        },
        annotations: read,
      },
      async run(dc, args) {
        const { props } = await dc.creature(args.creatureId);
        const slot = props.find((p) => p._id === args.slotId && !p.removed);
        if (!slot || !['propertySlot', 'class'].includes(slot.type)) {
          throw new DiceCloudError('not-found', `${args.slotId} is not a slot or class on this character`);
        }
        const { nodes, libraries } = slot.type === 'class'
          ? await dc.fillers('classFillers', [slot._id])
          : await dc.fillers('slotFillers', [slot._id, args.query || undefined]);
        const libraryNames = new Map(libraries.map((l) => [l._id, l.name]));
        return compact({
          slot: slot.name,
          options: nodes.filter((n) => !n.removed).map((n) => fillerEntry(n, libraryNames)),
          note: nodes.length >= 50 ? 'Only the first 50 are listed; narrow with query.' : undefined,
        });
      },
    },
    {
      name: 'search_library',
      writes: false,
      config: {
        title: 'Search libraries',
        description: 'Searches the libraries this account can use, by name or library tag, for content to add to a '
          + 'character: items, spells, features, actions and so on. Give creatureId to search only the libraries that '
          + 'character may use. Add a result with insert_from_library.',
        inputSchema: {
          query: z.string().min(1).max(100),
          type: z.string().max(32).optional().describe('Property type, such as spell, item, feature, action'),
          creatureId: creatureId.optional(),
          limit: z.number().int().min(1).max(100).optional(),
        },
        annotations: read,
      },
      async run(dc, args) {
        const nodes = await dc.call('libraryNodes.searchHeadless', compact({
          searchTerm: args.query, type: args.type, creatureId: args.creatureId, limit: args.limit,
        }));
        return nodes.map(({ _id, ...node }) => ({ id: _id, ...node }));
      },
    },

    // ── changing ─────────────────────────────────────────────────────────────
    {
      name: 'create_character',
      writes: true,
      config: {
        title: 'Create a character',
        description: 'Creates a character owned by this account. If exactly one ruleset is available it is added '
          + 'automatically. Returns the id and the slots to fill next. Use share_character to give a player access.',
        inputSchema: {
          name: z.string().min(1).max(100),
          alignment: z.string().max(50).optional(),
          gender: z.string().max(50).optional(),
          startingLevel: z.number().int().min(0).max(20).optional().describe('Experience is added to reach this level'),
        },
        annotations: write,
      },
      async run(dc, args) {
        const newId = await dc.call('creatures.insertCreature', compact({ ...args, startingLevel: args.startingLevel ?? 0 }));
        return { id: newId, slots: slotList(await dc.creature(newId)) };
      },
    },
    {
      name: 'update_character',
      writes: true,
      config: {
        title: 'Change name, alignment or gender',
        description: 'Changes a top-level field of the character: name, alignment, gender, color or picture URLs.',
        inputSchema: {
          creatureId,
          field: z.enum(['name', 'alignment', 'gender', 'color', 'picture', 'avatarPicture']),
          value: z.string().max(500),
        },
        annotations: { ...write, idempotentHint: true },
      },
      async run(dc, args) {
        await dc.call('creatures.update', { _id: args.creatureId, path: [args.field], value: args.value });
        return { updated: args.field };
      },
    },
    {
      name: 'share_character',
      writes: true,
      config: {
        title: 'Share a character',
        description: 'Gives a DiceCloud user read or write access to a character this account owns, removes their '
          + 'access (none), or makes them the owner (this account keeps write access).',
        inputSchema: {
          creatureId,
          username: z.string().min(1).max(100).describe('Username or email of the DiceCloud user'),
          access: z.enum(['reader', 'writer', 'none', 'owner']),
        },
        annotations: { ...write, destructiveHint: true },
      },
      async run(dc, args) {
        const userId = await dc.call('users.findUserByUsernameOrEmail', { usernameOrEmail: args.username });
        if (!userId) throw new DiceCloudError('not-found', `No DiceCloud user ${args.username}`);
        const docRef = { id: args.creatureId, collection: 'creatures' };
        if (args.access === 'owner') await dc.call('sharing.transferOwnership', { docRef, userId });
        else await dc.call('sharing.updateUserSharePermissions', { docRef, userId, role: args.access });
        return { username: args.username, access: args.access };
      },
    },
    {
      name: 'insert_from_library',
      writes: true,
      config: {
        title: 'Add library content',
        description: 'Copies library nodes onto a character: into a slot or class (parentPropertyId from list_slots), '
          + 'under another property, or at the top of the sheet when parentPropertyId is left out.',
        inputSchema: {
          creatureId,
          nodeIds: z.array(id).min(1).max(20).describe('Library node ids from search_library or list_slot_fillers'),
          parentPropertyId: id.optional(),
        },
        annotations: write,
      },
      async run(dc, args) {
        const parentRef = args.parentPropertyId
          ? { id: args.parentPropertyId, collection: 'creatureProperties' }
          : { id: args.creatureId, collection: 'creatures' };
        if (args.parentPropertyId) {
          const { props } = await dc.creature(args.creatureId);
          if (!props.some((p) => p._id === args.parentPropertyId && !p.removed)) {
            throw new DiceCloudError('not-found', `No property ${args.parentPropertyId} on this character`);
          }
        }
        const inserted = await dc.call('creatureProperties.insertPropertyFromLibraryNode', { nodeIds: args.nodeIds, parentRef });
        return { inserted };
      },
    },
    {
      name: 'update_property',
      writes: true,
      config: {
        title: 'Edit a property',
        description: 'Sets one field of a property, as editing it on the sheet does. path is a field name or a dotted '
          + 'path such as "name", "baseValue.calculation", "description.text" or "values.1.value"; see get_property '
          + 'for the fields. Calculations are DiceCloud formulas such as "strength + 2". Type, position and parent '
          + 'cannot be changed.',
        inputSchema: {
          propertyId: id,
          path: z.union([z.string().min(1).max(200), z.array(z.union([z.string(), z.number().int()])).min(1).max(10)]),
          value: z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.any()), z.record(z.any())]),
        },
        annotations: { ...write, idempotentHint: true },
      },
      async run(dc, args) {
        const path = propertyPath(args.path);
        await dc.call('creatureProperties.update', { _id: args.propertyId, path, value: args.value });
        return { updated: path.join('.') };
      },
    },
    {
      name: 'adjust_quantity',
      writes: true,
      config: {
        title: 'Change an item quantity',
        description: 'Adds to, removes from or sets the quantity of an item, such as arrows or gold. Removing more '
          + 'than there is leaves zero.',
        inputSchema: { propertyId: id, change: z.enum(['add', 'remove', 'set']), amount: z.number().min(0) },
        annotations: write,
      },
      async run(dc, args) {
        // DiceCloud's increment takes the amount to use up: a positive value lowers the quantity
        const [operation, value] = args.change === 'set' ? ['set', args.amount]
          : ['increment', args.change === 'remove' ? args.amount : -args.amount];
        await dc.call('creatureProperties.adjustQuantity', { _id: args.propertyId, operation, value });
        return { [args.change === 'set' ? 'set' : args.change === 'add' ? 'added' : 'removed']: args.amount };
      },
    },
    {
      name: 'equip_item',
      writes: true,
      config: {
        title: 'Equip or unequip',
        description: 'Equips or unequips an item; equipping moves it to the Equipment folder as the sheet does.',
        inputSchema: { propertyId: id, equipped: z.boolean() },
        annotations: { ...write, idempotentHint: true },
      },
      async run(dc, args) {
        await dc.call('creatureProperties.equip', { _id: args.propertyId, equipped: args.equipped });
        return { equipped: args.equipped };
      },
    },
    {
      name: 'flip_toggle',
      writes: true,
      config: {
        title: 'Flip a toggle',
        description: 'Switches a toggle property on or off, such as rage, a stance or a form. Check its state with '
          + 'get_character first: this flips it.',
        inputSchema: { propertyId: id },
        annotations: write,
      },
      async run(dc, args) {
        await dc.call('creatureProperties.flipToggle', { _id: args.propertyId });
        return { flipped: true };
      },
    },
    {
      name: 'remove_property',
      writes: true,
      config: {
        title: 'Remove or restore a property',
        description: 'Removes a property and everything under it from the sheet, or restores one removed earlier '
          + '(restore: true). Removed properties stay restorable until DiceCloud cleans them up.',
        inputSchema: { propertyId: id, restore: z.boolean().optional() },
        annotations: { ...write, destructiveHint: true },
      },
      async run(dc, args) {
        await dc.call(args.restore ? 'creatureProperties.restore' : 'creatureProperties.softRemove', { _id: args.propertyId });
        return { [args.restore ? 'restored' : 'removed']: args.propertyId };
      },
    },

    // ── rolling ──────────────────────────────────────────────────────────────
    {
      name: 'use_action',
      writes: true,
      config: {
        title: 'Use an action or attack',
        description: 'Does what the action\'s button on the sheet does: attack roll, damage, saving throws, resources '
          + 'spent, buffs applied. Rolls on the server and writes to the character log. Ids from list_actions.',
        inputSchema: { creatureId, actionId: id, targetIds, advantage, choices },
        annotations: roll,
      },
      async run(dc, args) {
        const result = await dc.call('actions.runHeadless', compact({
          creatureId: args.creatureId, kind: 'action', propertyId: args.actionId, targetIds: args.targetIds,
          advantage: advantageValue[args.advantage], choices: args.choices,
        }));
        return actionOutcome(result, args.choices);
      },
    },
    {
      name: 'cast_spell',
      writes: true,
      config: {
        title: 'Cast a spell',
        description: 'Casts a prepared spell as the sheet\'s cast dialog does. Without slotLevel a levelled spell uses '
          + 'the lowest spell slot left that is high enough; cantrips need no slot. slotLevel above the spell\'s level '
          + 'upcasts it. Ids from list_spells.',
        inputSchema: {
          creatureId,
          spellId: id,
          slotLevel: z.number().int().min(1).max(9).optional(),
          ritual: z.boolean().optional().describe('Cast as a ritual, without a slot'),
          withoutSpellSlot: z.boolean().optional().describe('For spells marked as cast without slots'),
          targetIds,
          advantage,
          choices,
        },
        annotations: roll,
      },
      async run(dc, args) {
        const result = await dc.call('actions.runHeadless', compact({
          creatureId: args.creatureId, kind: 'castSpell', propertyId: args.spellId, slotLevel: args.slotLevel,
          ritual: args.ritual, withoutSpellSlot: args.withoutSpellSlot, targetIds: args.targetIds,
          advantage: advantageValue[args.advantage], choices: args.choices,
        }));
        return actionOutcome(result, args.choices);
      },
    },
    {
      name: 'roll_check',
      writes: true,
      config: {
        title: 'Roll a check or saving throw',
        description: 'Rolls an ability check, skill check or saving throw by variable name, for example strength, '
          + 'athletics, perception, dexteritySave. Variable names are in get_character.',
        inputSchema: {
          creatureId,
          variableName: z.string().min(1).max(64),
          dc: z.number().int().min(0).max(100).optional().describe('Difficulty class to show with the roll'),
          advantage,
        },
        annotations: roll,
      },
      async run(dc, args) {
        const result = await dc.call('actions.runHeadless', compact({
          creatureId: args.creatureId, kind: 'check', variableName: args.variableName, dc: args.dc,
          advantage: advantageValue[args.advantage],
        }));
        return actionOutcome(result);
      },
    },
    {
      name: 'adjust_attribute',
      writes: true,
      config: {
        title: 'Damage, heal or set an attribute',
        description: 'Changes the current value of an attribute such as hit points, a resource (ki, sorcery points), '
          + 'hit dice or a spell slot, the way the sheet\'s + and - do: damage lowers it, heal raises it, set gives '
          + 'it a value. Triggers on the attribute run. Writes to the character log.',
        inputSchema: {
          creatureId,
          propertyId: id.describe('Attribute id from get_character'),
          change: z.enum(['damage', 'heal', 'set']),
          amount: z.number().int().min(0).max(10000),
        },
        annotations: roll,
      },
      async run(dc, args) {
        const [operation, value] = args.change === 'set' ? ['set', args.amount]
          : ['increment', args.change === 'damage' ? args.amount : -args.amount];
        const result = await dc.call('actions.runHeadless', {
          creatureId: args.creatureId, kind: 'damage', propertyId: args.propertyId, operation, value,
        });
        return actionOutcome(result);
      },
    },
    {
      name: 'rest',
      writes: true,
      config: {
        title: 'Short or long rest',
        description: 'Takes a short or long rest as the sheet\'s rest buttons do, resetting whatever resets on it.',
        inputSchema: { creatureId, type: z.enum(['short', 'long']) },
        annotations: roll,
      },
      async run(dc, args) {
        const result = await dc.call('actions.runHeadless', {
          creatureId: args.creatureId, kind: 'rest', restType: args.type === 'long' ? 'longRest' : 'shortRest',
        });
        return actionOutcome(result);
      },
    },
  ];
}

/** Registers the tools on an McpServer. With readOnly, tools that change anything are left out. */
export function registerTools(server, dc, { readOnly = false, log = () => {} } = {}) {
  const registered = [];
  for (const tool of toolDefinitions()) {
    if (readOnly && tool.writes) continue;
    server.registerTool(tool.name, tool.config, async (args) => {
      const started = Date.now();
      try {
        const value = await tool.run(dc, args || {});
        log({ tool: tool.name, ok: true, ms: Date.now() - started });
        return ok(value);
      } catch (e) {
        log({ tool: tool.name, ok: false, ms: Date.now() - started, error: e.code || e.name });
        if (e instanceof DiceCloudError) return failure(`${e.code}: ${e.message}`);
        throw e;
      }
    });
    registered.push(tool.name);
  }
  return registered;
}
