// Turns what the sheet subscribes to (a creature, its properties, its variables and its log) into
// short summaries for a language model. Pure functions: no DiceCloud calls.

const TEXT_LIMIT = 300;

/** Removes undefined, null and empty-array values so summaries stay small */
export function compact(object) {
  const out = {};
  for (const [key, value] of Object.entries(object)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

/** The value of a computed field ({ calculation, value }), or a plain number */
export const calc = (field) => (field && typeof field === 'object' ? field.value : field);

/** The text of an inline-calculation field ({ text, value }), cut to a readable length */
export function text(field, limit = TEXT_LIMIT) {
  const value = field && typeof field === 'object' ? (field.value ?? field.text) : field;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

const live = (props) => props.filter((p) => !p.removed);
/** On the sheet and counting: not removed, not deactivated, not overridden by a same-named property */
const active = (props) => live(props).filter((p) => !p.inactive && !p.overridden);
const byLeft = (a, b) => (a.left ?? 0) - (b.left ?? 0);
const ofType = (props, type) => props.filter((p) => p.type === type).sort(byLeft);
const attributes = (props, attributeType) => ofType(props, 'attribute').filter((p) => p.attributeType === attributeType);
const skills = (props, skillType) => ofType(props, 'skill').filter((p) => p.skillType === skillType);
const proficiencyName = { 0: undefined, 0.49: 'half (rounded down)', 0.5: 'half', 1: 'proficient', 2: 'expertise' };

/** The property a variable points at, or the variable's own computed value */
export function resolveVariable(name, { variables, props }) {
  const variable = variables?.[name];
  if (!variable) return undefined;
  if (variable._propId) {
    const prop = props.find((p) => p._id === variable._propId);
    return prop ? { property: prop } : undefined;
  }
  return { value: variable.value ?? variable };
}

export function characterListEntry(creature, userId) {
  const access = creature.owner === userId ? 'owner'
    : (creature.writers || []).includes(userId) ? 'writer'
      : (creature.readers || []).includes(userId) ? 'reader' : 'public';
  return compact({ id: creature._id, name: creature.name, alignment: creature.alignment, access });
}

const stat = (p) => compact({ id: p._id, name: p.name, variableName: p.variableName, value: p.value });
const pool = (p) => compact({ id: p._id, name: p.name, variableName: p.variableName, current: p.value, max: p.total });

/** The front page of the sheet */
export function characterSummary({ creature, props, variables }) {
  const on = active(props);
  const level = resolveVariable('level', { variables, props });
  return compact({
    id: creature._id,
    name: creature.name,
    alignment: creature.alignment,
    gender: creature.gender,
    tabletopId: creature.tabletopId,
    level: level?.property?.value ?? level?.value,
    classes: ofType(on, 'class').map((c) => compact({ id: c._id, name: c.name, variableName: c.variableName, level: c.level })),
    abilities: attributes(on, 'ability').map((a) => compact({
      id: a._id, name: a.name, variableName: a.variableName, score: a.value, modifier: a.modifier,
    })),
    savingThrows: skills(on, 'save').map((s) => compact({
      id: s._id, name: s.name, variableName: s.variableName, bonus: s.value, proficiency: proficiencyName[s.proficiency],
    })),
    skills: skills(on, 'skill').map((s) => compact({
      id: s._id,
      name: s.name,
      variableName: s.variableName,
      bonus: s.value,
      proficiency: proficiencyName[s.proficiency],
      advantage: s.advantage > 0 ? 'advantage' : s.advantage < 0 ? 'disadvantage' : undefined,
      passive: typeof s.value === 'number' ? 10 + s.value + (s.passiveBonus || 0) : undefined,
    })),
    hitPoints: attributes(on, 'healthBar').map(pool),
    stats: attributes(on, 'stat').map(stat),
    modifiers: attributes(on, 'modifier').map(stat),
    resources: attributes(on, 'resource').map(pool),
    spellSlots: attributes(on, 'spellSlot').map((s) => compact({ ...pool(s), level: calc(s.spellSlotLevel) })),
    hitDice: attributes(on, 'hitDice').map((h) => compact({ ...pool(h), die: h.hitDiceSize })),
    conditions: ofType(on, 'buff').map((b) => compact({ id: b._id, name: b.name })),
    toggles: ofType(live(props), 'toggle').filter((t) => t.showUI)
      .map((t) => compact({ id: t._id, name: t.name, on: !!t.enabled && !t.disabled && !t.inactive })),
  });
}

/** Actions and attacks that can be used, with what they need */
export function actionList({ props }) {
  return ofType(live(props), 'action').map((a) => compact({
    id: a._id,
    name: a.name,
    actionType: a.actionType,
    attackBonus: calc(a.attackRoll),
    target: a.target,
    uses: calc(a.uses),
    usesLeft: calc(a.uses) !== undefined ? a.usesLeft : undefined,
    resources: [
      ...(a.resources?.attributesConsumed || []).map((r) => `${calc(r.quantity) ?? 1} ${r.statName || r.variableName}`
        + `${r.available !== undefined ? ` (${r.available} left)` : ''}`),
      ...(a.resources?.itemsConsumed || []).map((r) => `${calc(r.quantity) ?? 1} ${r.itemName || r.tag || 'item'}`
        + `${r.available !== undefined ? ` (${r.available} left)` : ''}`),
    ],
    cannotUse: a.inactive ? 'inactive on the sheet' : a.insufficientResources ? 'not enough resources' : undefined,
    summary: text(a.summary),
  }));
}

/** Spells, whether each can be cast now, and the slots to cast them with */
export function spellList({ props }) {
  const all = live(props);
  const names = new Map(all.map((p) => [p._id, p.name]));
  const spells = ofType(all, 'spell').map((s) => {
    const prepared = !!(s.prepared || s.alwaysPrepared);
    return compact({
      id: s._id,
      name: s.name,
      level: s.level || 0,
      spellList: names.get(s.parentId),
      prepared: s.alwaysPrepared ? 'always' : prepared,
      castable: !s.inactive && prepared,
      ritual: s.ritual || undefined,
      concentration: s.concentration || undefined,
      castWithoutSpellSlots: s.castWithoutSpellSlots || undefined,
      school: s.school,
      castingTime: s.castingTime,
      range: s.range,
      duration: s.duration,
      attackBonus: calc(s.attackRoll),
      summary: text(s.summary),
    });
  }).sort((a, b) => a.level - b.level);
  const slots = attributes(active(props), 'spellSlot')
    .map((s) => compact({ ...pool(s), level: calc(s.spellSlotLevel) }))
    .sort((a, b) => (a.level ?? 0) - (b.level ?? 0));
  return { spells, spellSlots: slots };
}

/** Slots and classes, what fills them and how much room is left, for building a character */
export function slotList({ props }) {
  const all = live(props);
  const childNames = (id) => all.filter((p) => p.parentId === id).sort(byLeft).map((p) => p.name || p.type);
  const slots = ofType(all, 'propertySlot').map((s) => compact({
    id: s._id,
    kind: 'slot',
    name: s.name,
    accepts: s.slotType,
    tags: s.slotTags,
    expected: calc(s.quantityExpected),
    filled: s.totalFilled,
    spaceLeft: s.spaceLeft,
    contains: childNames(s._id),
    inactive: s.inactive || undefined,
    ignored: s.ignored || undefined,
  }));
  const classes = ofType(all, 'class').map((c) => compact({
    id: c._id,
    kind: 'class',
    name: c.name,
    variableName: c.variableName,
    level: c.level,
    missingLevels: c.missingLevels,
    contains: childNames(c._id),
  }));
  return [...slots, ...classes];
}

/** Properties whose name, variable name or type matches */
export function findProperties({ props }, { query, type, includeInactive = false, limit = 50 }) {
  const needle = query?.toLowerCase();
  const names = new Map(props.map((p) => [p._id, p.name]));
  const matches = (includeInactive ? live(props) : active(props))
    .filter((p) => !type || p.type === type)
    .filter((p) => !needle || p.name?.toLowerCase().includes(needle) || p.variableName?.toLowerCase().includes(needle))
    .sort(byLeft);
  return {
    total: matches.length,
    properties: matches.slice(0, limit).map((p) => compact({
      id: p._id,
      type: p.type,
      name: p.name,
      variableName: p.variableName,
      value: typeof p.value === 'number' || typeof p.value === 'string' ? p.value : undefined,
      quantity: p.type === 'item' ? p.quantity : undefined,
      equipped: p.type === 'item' ? !!p.equipped : undefined,
      under: names.get(p.parentId),
      inactive: p.inactive || undefined,
    })),
  };
}

// Engine bookkeeping that means nothing to a reader
const INTERNAL_KEYS = new Set([
  'parseNode', 'valueNode', 'hash', 'ancestors', 'parent', 'order', 'left', 'right', 'dirty',
  'effectIds', 'proficiencyIds', 'triggerIds', 'damageTriggerIds', 'checkTriggerIds', 'ammoTriggerIds',
  'dependencies', 'definitions', 'inlineCalculations', 'parseError', 'errors', 'root', 'color', 'icon',
]);

/** One property with the engine's working data stripped */
export function propertyDetail(prop) {
  const strip = (value) => {
    if (Array.isArray(value)) return value.map(strip);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [key, inner] of Object.entries(value)) {
      if (INTERNAL_KEYS.has(key)) continue;
      out[key] = strip(inner);
    }
    return out;
  };
  return { ...strip(prop), creatureId: prop.root?.id };
}

/** One log entry as lines of text */
export function logLines(content) {
  return (content || [])
    .filter((entry) => !entry.silenced)
    .map((entry) => [entry.name, entry.value].filter(Boolean).join(': '))
    .filter(Boolean);
}

const dateOf = (log) => {
  const d = log.date;
  if (d && typeof d === 'object' && '$date' in d) return new Date(d.$date);
  return d ? new Date(d) : undefined;
};

/** The newest log entries first */
export function recentLog({ logs }, limit = 10) {
  return [...logs]
    .sort((a, b) => (dateOf(b)?.getTime() ?? 0) - (dateOf(a)?.getTime() ?? 0))
    .slice(0, limit)
    .map((log) => compact({ date: dateOf(log)?.toISOString(), actionId: log.actionId, lines: logLines(log.content) }));
}

/** A library node offered for a slot or class */
export function fillerEntry(node, libraryNames) {
  const target = node.type === 'reference' ? node.cache?.node : undefined;
  return compact({
    id: node._id,
    name: node.name || target?.name,
    type: target?.type || node.type,
    level: node.level ?? target?.level,
    tags: node.libraryTags,
    condition: node.slotFillerConditionNote,
    library: libraryNames.get(node.root?.id),
  });
}
