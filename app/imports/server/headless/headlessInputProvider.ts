import InputProvider, { Advantage } from '/imports/api/engine/action/functions/userInput/InputProvider';
import getDeterministicDiceRoller from '/imports/api/engine/action/functions/userInput/getDeterministicDiceRoller';
import getPropertyTitle from '/imports/api/utility/getPropertyTitle';

/**
 * Answers given up front by a client that cannot show the action dialog
 */
export type HeadlessInput = {
  /** Used for every advantage and check prompt; the property's own suggestion when undefined */
  advantage?: Advantage;
  /** One answer per choice prompt, in the order the prompts come up; each answer is a list of ids */
  choices?: string[][];
  /** Targets used when the action asks for them */
  targetIds?: string[];
};

export type ChoiceRequest = {
  kind: 'choose';
  /** Which choice prompt this is, counting from 0: the answer goes at this index of `choices` */
  index: number;
  options: { _id: string, name: string, type?: string, summary?: string }[];
  min: number;
  /** -1 means no upper limit */
  max: number;
};

/**
 * Thrown when the action reaches a choice that was not answered in advance. Nothing has been
 * written at that point: applying an action only collects results in memory.
 */
export class NeedsInput {
  request: ChoiceRequest;
  constructor(request: ChoiceRequest) {
    this.request = request;
  }
}

const SUMMARY_LIMIT = 200;

/**
 * What an option does, for a reader who cannot see the sheet: its own summary or description, or
 * for the properties that usually have no name (an adjustment shows as "Attribute damage"), what
 * they change.
 */
function optionSummary(prop: any): string | undefined {
  const text = [prop.summary, prop.description]
    .map(field => field?.value ?? field?.text)
    .find(value => typeof value === 'string' && value.trim());
  if (text) return text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT)}…` : text;
  const amount = prop.amount?.value ?? prop.amount?.calculation;
  if (prop.type === 'adjustment' && prop.stat) {
    return `${prop.stat} ${prop.operation === 'set' ? 'set to' : 'changed by'} ${amount}`;
  }
  if (prop.type === 'damage' && amount !== undefined) {
    return `${amount} ${prop.damageType || ''}`.trim();
  }
  return undefined;
}

/**
 * The engine has called choose() both with a [min, max] tuple and, through the action dialog,
 * with nothing at all, in which case the dialog allows picking none or one.
 */
function normaliseQuantity(quantity: unknown): [number, number] {
  if (Array.isArray(quantity) && quantity.length === 2) {
    return [Number(quantity[0]) || 0, Number(quantity[1])];
  }
  if (quantity && typeof quantity === 'object' && 'min' in quantity && 'max' in quantity) {
    const q = quantity as { min: number, max: number };
    return [Number(q.min) || 0, Number(q.max)];
  }
  return [0, 1];
}

/**
 * Input provider for running an action on the server without a person at the controls.
 * Dice come from the same deterministic roller runAction uses, seeded on the action id, so the
 * client never supplies a roll.
 */
export default function getHeadlessInputProvider(
  actionId: string, input: HeadlessInput
): InputProvider {
  const rollDice = getDeterministicDiceRoller(actionId);
  let chooseIndex = 0;
  return {
    targetIds() {
      return Promise.resolve(input.targetIds ?? []);
    },
    nextStep() {
      return Promise.resolve();
    },
    rollDice(dice) {
      return rollDice(dice);
    },
    async choose(choices, quantity) {
      const index = chooseIndex++;
      const [min, max] = normaliseQuantity(quantity);
      const answer = input.choices?.[index];
      if (answer === undefined || answer === null) {
        throw new NeedsInput({
          kind: 'choose',
          index,
          options: choices.map(choice => {
            const summary = optionSummary(choice);
            return {
              _id: choice._id,
              name: getPropertyTitle(choice),
              type: choice.type,
              ...summary && { summary },
            };
          }),
          min,
          max,
        });
      }
      const allowed = new Set(choices.map(choice => choice._id));
      const unknown = answer.filter(id => !allowed.has(id));
      if (unknown.length) {
        throw new Meteor.Error('invalid-choice',
          `Choice ${index}: ${unknown.join(', ')} is not one of the options`);
      }
      if (new Set(answer).size !== answer.length) {
        throw new Meteor.Error('invalid-choice', `Choice ${index}: an option is chosen twice`);
      }
      if (answer.length < min || (max !== -1 && answer.length > max)) {
        const range = max === -1 ? `at least ${min}` : min === max ? `${min}` : `${min} to ${max}`;
        throw new Meteor.Error('invalid-choice',
          `Choice ${index}: choose ${range} option(s), got ${answer.length}`);
      }
      return answer;
    },
    advantage(suggestedAdvantage) {
      return Promise.resolve(input.advantage ?? suggestedAdvantage);
    },
    check(suggestedParams) {
      return Promise.resolve({
        ...suggestedParams,
        advantage: input.advantage ?? suggestedParams.advantage,
      });
    },
  };
}
