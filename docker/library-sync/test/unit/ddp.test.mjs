import test from 'node:test';
import assert from 'node:assert/strict';
import { DDP, meteorId } from '../../src/ddp.mjs';

// The pattern peerlibrary:subscription-data checks subscription ids against (Match.DocumentId)
const METEOR_ID = /^[23456789ABCDEFGHJKLMNPQRSTWXYZabcdefghijkmnopqrstuvwxyz]{17}$/;

test('meteorId makes ids in the form of Meteor\'s Random.id()', () => {
  const ids = Array.from({ length: 200 }, meteorId);
  assert.ok(ids.every((id) => METEOR_ID.test(id)), ids.find((id) => !METEOR_ID.test(id)));
  assert.equal(new Set(ids).size, ids.length);
});

test('subscriptions are sent with Meteor-style ids and settle on ready', async () => {
  const ddp = new DDP('ws://unused');
  const sent = [];
  ddp.send = (message) => sent.push(message);
  const pending = ddp.sub('slotFillers', ['slotId']);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].msg, 'sub');
  assert.match(sent[0].id, METEOR_ID);
  ddp.dispatch({ msg: 'ready', subs: [sent[0].id] });
  assert.deepEqual(await pending, { ok: true, id: sent[0].id });
});
