import { ValidatedMethod } from 'meteor/mdg:validated-method';
import { RateLimiterMixin } from 'ddp-rate-limiter-mixin';
import SimpleSchema from 'simpl-schema';
import Libraries from '/imports/api/library/Libraries';
import LibraryNodes from '/imports/api/library/LibraryNodes';
import getCreatureLibraryIds from '/imports/api/library/getCreatureLibraryIds';
import getUserLibraryIds from '/imports/api/library/getUserLibraryIds';
import { assertViewPermission } from '/imports/api/sharing/sharingPermissions';
import { getCreature } from '/imports/api/engine/loadCreatures';
import { getFilter } from '/imports/api/parenting/parentingFunctions';
import escapeRegex from '/imports/api/utility/escapeRegex';

/**
 * libraryNodes.searchHeadless: the search behind the sheet's "insert from library" dialog, as a
 * method. The searchLibraryNodes publication reads its search term and type through subscription
 * data, which only the web client can set.
 *
 * Searches the libraries the user can use (or, given a creature, the ones that creature may use)
 * for nodes that opted in to search, by name or library tag. Returns a short summary per node.
 */

const TEXT_LIMIT = 300;

const short = (text: unknown) => {
  if (typeof text !== 'string' || !text) return undefined;
  return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text;
};

export const searchLibraryNodesHeadless = new ValidatedMethod({
  name: 'libraryNodes.searchHeadless',
  validate: new SimpleSchema({
    searchTerm: { type: String, min: 1, max: 100 },
    type: { type: String, max: 32, optional: true },
    creatureId: { type: String, regEx: SimpleSchema.RegEx.Id, optional: true },
    limit: { type: SimpleSchema.Integer, min: 1, max: 100, optional: true },
  }).validator({ clean: true }),
  mixins: [RateLimiterMixin],
  rateLimit: {
    numRequests: 10,
    timeInterval: 5000,
  },
  run({ searchTerm, type, creatureId, limit = 20 }: {
    searchTerm: string, type?: string, creatureId?: string, limit?: number,
  }) {
    if (Meteor.isClient) return;
    const userId = this.userId;
    if (!userId) throw new Meteor.Error('not-logged-in', 'You need to be logged in to search libraries');

    let libraryIds: string[];
    if (creatureId) {
      assertViewPermission(getCreature(creatureId), userId);
      libraryIds = getCreatureLibraryIds(creatureId, userId);
    } else {
      libraryIds = getUserLibraryIds(userId);
    }
    // No libraries to search; the filter below refuses an empty list
    if (!libraryIds.length) return [];

    // The same filter as the searchLibraryNodes publication
    const filter: any = {
      ...getFilter.descendantsOfAllRoots(libraryIds),
      removed: { $ne: true },
      searchable: true,
      $and: [{
        $or: [
          { name: { $regex: escapeRegex(searchTerm), $options: 'i' } },
          { libraryTags: searchTerm },
        ],
      }],
    };
    if (type) {
      filter.$and.push({ $or: [{ type }, { slotFillerType: type }] });
    }

    const nodes = LibraryNodes.find(filter, {
      sort: { name: 1, 'root.id': 1, left: 1 },
      limit,
      fields: {
        _id: 1, name: 1, type: 1, root: 1, libraryTags: 1, slotFillerType: 1,
        level: 1, actionType: 1, attributeType: 1, skillType: 1,
        'summary.text': 1, 'description.text': 1,
      },
    }).fetch();

    const libraryNames = new Map(Libraries.find({
      _id: { $in: [...new Set(nodes.map((node: any) => node.root?.id))] },
    }, { fields: { name: 1 } }).map((library: any) => [library._id, library.name]));

    return nodes.map((node: any) => ({
      _id: node._id,
      name: node.name,
      type: node.type,
      libraryId: node.root?.id,
      libraryName: libraryNames.get(node.root?.id),
      ...node.slotFillerType && { slotFillerType: node.slotFillerType },
      ...node.libraryTags?.length && { libraryTags: node.libraryTags },
      ...node.level !== undefined && { level: node.level },
      ...node.actionType && { actionType: node.actionType },
      ...node.attributeType && { attributeType: node.attributeType },
      ...node.skillType && { skillType: node.skillType },
      ...short(node.summary?.text) && { summary: short(node.summary?.text) },
      ...!node.summary?.text && short(node.description?.text) && { description: short(node.description?.text) },
    }));
  },
});
