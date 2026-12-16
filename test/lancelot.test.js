import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateSetup, createGame, reduce, viewFor, nightKnowledge, currentSide, roleDeck,
  ACTIONS, PHASES, RuleError, LOYALTY_DECK,
} from '../src/index.js';
import { rigged, propose, voteAll, quest, round, makePlayers, seeded } from './helpers.js';

const throwsCode = (fn, code) => assert.throws(fn, (e) => e instanceof RuleError && e.code === code);
const sees = (state, id) => Object.fromEntries(nightKnowledge(state, id).map((k) => [k.id, k.as]));

// p0 Merlin, p1 good Lancelot, p2 servant, p3 servant, p4 Assassin, p5 evil Lancelot, p6 minion
const SEVEN = ['merlin', 'goodLancelot', 'servant', 'servant', 'assassin', 'evilLancelot', 'minion'];
const OPTS = { roles: ['merlin', 'assassin', 'goodLancelot', 'evilLancelot'] };

/** A rigged game whose loyalty deck is dealt in the given order. */
function withDeck(deck, roles = SEVEN, opts = OPTS) {
  const g = rigged(roles, opts);
  g.lancelot.deck = [...deck];
  return g;
}

test('both Lancelots come together, taking a good and an evil seat', () => {
  throwsCode(() => validateSetup(7, { roles: ['goodLancelot'] }), 'lancelots-together');
  throwsCode(() => validateSetup(7, { roles: ['evilLancelot'] }), 'lancelots-together');
  assert.ok(validateSetup(7, OPTS));
  // 5 players have only 2 evil seats: the Assassin and evil Lancelot fill them.
  assert.ok(validateSetup(5, OPTS));
  throwsCode(() => validateSetup(5, { roles: [...OPTS.roles, 'percival', 'morgana'] }), 'too-many-evil-roles');
  const deck = roleDeck(7, OPTS.roles);
  assert.equal(deck.filter((r) => r === 'goodLancelot').length, 1);
  assert.equal(deck.filter((r) => r === 'evilLancelot').length, 1);
});

test('evil Lancelot is hidden from Merlin and from the other evil players, and sees no one', () => {
  const g = rigged(SEVEN, OPTS);
  assert.deepEqual(sees(g, 'p0'), { p4: 'evil', p6: 'evil' }, 'Merlin');
  assert.deepEqual(sees(g, 'p4'), { p6: 'evil' }, 'Assassin');
  assert.deepEqual(sees(g, 'p6'), { p4: 'evil' }, 'minion');
  assert.deepEqual(sees(g, 'p5'), {}, 'evil Lancelot');
  assert.deepEqual(sees(g, 'p1'), {}, 'good Lancelot');
});

test('the loyalty deck has 5 "stay" and 2 "switch" cards, and stays secret', () => {
  assert.equal(LOYALTY_DECK.length, 7);
  assert.equal(LOYALTY_DECK.filter((c) => c === 'switch').length, 2);
  const g = createGame(makePlayers(7), OPTS, seeded(5));
  assert.deepEqual([...g.lancelot.deck].sort(), [...LOYALTY_DECK].sort());
  const v = viewFor(g, 'p0');
  assert.deepEqual(v.lancelot, { revealed: [], switched: false });
  assert.ok(!('deck' in v.lancelot));
  assert.equal(createGame(makePlayers(7), {}, seeded(5)).lancelot, null, 'no deck without Lancelot');
});

test('a card is revealed at the start of quests 3, 4 and 5 only', () => {
  let s = withDeck(['stay', 'stay', 'stay', 'switch', 'switch', 'stay', 'stay']);
  s = round(s, ['p0', 'p1']);
  assert.deepEqual(s.lancelot.revealed, [], 'none before quest 3');
  s = round(s, ['p0', 'p1', 'p2']);
  assert.deepEqual(s.lancelot.revealed, [{ quest: 2, card: 'stay' }]);
  s = round(s, ['p4', 'p0', 'p1'], ['p4']);
  s = round(s, ['p4', 'p6', 'p0', 'p1'], ['p4', 'p6']);
  assert.equal(s.quest, 4);
  assert.deepEqual(s.lancelot.revealed.map((r) => r.quest), [2, 3, 4]);
  assert.equal(s.lancelot.deck.length, 4);
});

test('a switch card swaps the Lancelots, and a second one swaps them back', () => {
  let s = withDeck(['switch', 'stay', 'switch']);
  s = round(s, ['p0', 'p1']);
  s = round(s, ['p0', 'p2', 'p3']);
  assert.equal(s.lancelot.switched, true);
  assert.equal(currentSide(s, 'p1'), 'evil');
  assert.equal(currentSide(s, 'p5'), 'good');
  assert.equal(currentSide(s, 'p0'), 'good', 'others keep their side');
  assert.equal(viewFor(s, 'p1').me.side, 'evil');
  assert.equal(viewFor(s, 'p1').me.startSide, 'good');
  assert.equal(viewFor(s, 'p2').lancelot.switched, true, 'the switch is public');

  // Now good Lancelot may fail a quest, and evil Lancelot must succeed.
  const onQuest = voteAll(propose(s, ['p1', 'p5', 'p2']), true);
  assert.equal(viewFor(onQuest, 'p1').me.canFail, true);
  assert.equal(viewFor(onQuest, 'p5').me.canFail, false);
  throwsCode(() => reduce(onQuest, { type: ACTIONS.PLAY_QUEST_CARD, playerId: 'p5', success: false }), 'good-must-succeed');
  s = quest(onQuest, ['p1']);
  assert.equal(s.questResults[2].success, false);

  // Quest 4 reveals "stay"; quest 4 fails (two Fail cards with 7 players), then quest 5
  // reveals the second switch.
  s = round(s, ['p1', 'p4', 'p0', 'p2'], ['p1', 'p4']);
  assert.equal(s.quest, 4);
  assert.equal(s.lancelot.switched, false);
  assert.equal(currentSide(s, 'p1'), 'good');
});

test('the Lady of the Lake sees a Lancelot\'s side at the time of the check', () => {
  let s = withDeck(['switch', 'stay', 'stay'], SEVEN, { ...OPTS, ladyOfTheLake: true });
  s = round(s, ['p0', 'p2']);
  s = round(s, ['p0', 'p2', 'p3']);
  assert.equal(s.phase, PHASES.LADY);
  // The Lady is used before the next quest starts, so before quest 3's loyalty card.
  s = reduce(s, { type: ACTIONS.LADY_EXAMINE, playerId: s.lady.holder, targetId: 'p1' });
  assert.equal(s.lady.findings[0].side, 'good');
  assert.equal(s.lancelot.switched, true, 'quest 3 then reveals the switch');
});

test('a switched Lancelot wins with his new side, as the final view shows', () => {
  let s = withDeck(['switch', 'stay', 'stay']);
  s = round(s, ['p4', 'p0'], ['p4']);
  s = round(s, ['p4', 'p0', 'p2'], ['p4']);
  // Lancelots have switched: the former good Lancelot helps evil fail a third quest.
  s = round(s, ['p1', 'p0', 'p2'], ['p1']);
  assert.equal(s.winner, 'evil');
  const v = viewFor(s, 'p1');
  assert.equal(v.me.side, 'evil');
  assert.equal(v.sides.p1, 'evil');
  assert.equal(v.sides.p5, 'good');
  assert.equal(viewFor(s, 'p5').me.side, 'good');
});
