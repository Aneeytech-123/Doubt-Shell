const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

/** A doubt in CN by `asker` with one answer by `helper`. */
async function doubtWithAnswer(asker, helper, body = 'Here is a detailed explanation.') {
  await h.join(asker, 'CN');
  await h.join(helper, 'CN');
  const doubt = (await h.postDoubt(asker, 'CN')).body.doubt;
  const answer = (await h.send(helper, 'post', `/api/doubts/${doubt.id}/answers`, { body })).body.answer;
  return { doubt, answer };
}

describe('Upvoting answers', () => {
  let ctx;
  beforeEach(() => { ctx = h.makeApp(); });

  test('a room member can upvote an answer once, and take the vote back', async () => {
    const asker = await h.registerStudent(ctx.app);
    const helper = await h.registerStudent(ctx.app);
    const { doubt, answer } = await doubtWithAnswer(asker, helper);
    const url = `/api/doubts/${doubt.id}/answers/${answer.id}/vote`;

    let res = await h.send(asker, 'post', url);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { answerId: answer.id, votes: 1, votedByMe: true });

    res = await h.send(asker, 'post', url); // second click: still one vote
    assert.equal(res.body.votes, 1);

    const view = await asker.get(`/api/doubts/${doubt.id}`);
    assert.equal(view.body.answers[0].votes, 1);
    assert.equal(view.body.answers[0].votedByMe, true);

    res = await h.send(asker, 'delete', url);
    assert.deepEqual(res.body, { answerId: answer.id, votes: 0, votedByMe: false });
  });

  test('you cannot upvote your own answer', async () => {
    const asker = await h.registerStudent(ctx.app);
    const helper = await h.registerStudent(ctx.app);
    const { doubt, answer } = await doubtWithAnswer(asker, helper);
    const res = await h.send(helper, 'post', `/api/doubts/${doubt.id}/answers/${answer.id}/vote`);
    assert.equal(res.status, 400);
  });

  test('you must join the room to vote', async () => {
    const asker = await h.registerStudent(ctx.app);
    const helper = await h.registerStudent(ctx.app);
    const outsider = await h.registerStudent(ctx.app);
    const { doubt, answer } = await doubtWithAnswer(asker, helper);
    const res = await h.send(outsider, 'post', `/api/doubts/${doubt.id}/answers/${answer.id}/vote`);
    assert.equal(res.status, 403);
  });

  test('an answer id from another doubt is rejected', async () => {
    const asker = await h.registerStudent(ctx.app);
    const helper = await h.registerStudent(ctx.app);
    const first = await doubtWithAnswer(asker, helper);
    const other = (await h.postDoubt(asker, 'CN', { title: 'A second, different question' })).body.doubt;
    const res = await h.send(asker, 'post', `/api/doubts/${other.id}/answers/${first.answer.id}/vote`);
    assert.equal(res.status, 404);
  });

  test('answers are ordered by votes', async () => {
    const asker = await h.registerStudent(ctx.app);
    const helperA = await h.registerStudent(ctx.app);
    const helperB = await h.registerStudent(ctx.app);
    const { doubt, answer: first } = await doubtWithAnswer(asker, helperA, 'First answer');
    await h.join(helperB, 'CN');
    const second = (await h.send(helperB, 'post', `/api/doubts/${doubt.id}/answers`, { body: 'Second answer' })).body.answer;

    await h.send(asker, 'post', `/api/doubts/${doubt.id}/answers/${second.id}/vote`);
    const view = await asker.get(`/api/doubts/${doubt.id}`);
    assert.deepEqual(view.body.answers.map((a) => a.id), [second.id, first.id]);
  });
});

describe('Accepted answers', () => {
  let ctx;
  beforeEach(() => { ctx = h.makeApp(); });

  test('the asker can accept an answer; it is shown first and its author is notified', async () => {
    const asker = await h.registerStudent(ctx.app, { fullName: 'Asha Patil' });
    const helperA = await h.registerStudent(ctx.app);
    const helperB = await h.registerStudent(ctx.app);
    const { doubt } = await doubtWithAnswer(asker, helperA, 'Older answer');
    await h.join(helperB, 'CN');
    const best = (await h.send(helperB, 'post', `/api/doubts/${doubt.id}/answers`, { body: 'The best answer' })).body.answer;

    const res = await h.send(asker, 'patch', `/api/doubts/${doubt.id}/accept`, { answerId: best.id });
    assert.equal(res.status, 200);
    assert.equal(res.body.doubt.acceptedAnswerId, best.id);
    assert.equal(res.body.answers[0].id, best.id);
    assert.equal(res.body.answers[0].isAccepted, true);

    const notes = (await helperB.get('/api/notifications')).body.notifications;
    assert.equal(notes[0].type, 'accepted');
    assert.match(notes[0].message, /Asha Patil accepted your answer/);

    // Accepting the same answer again does not notify twice.
    await h.send(asker, 'patch', `/api/doubts/${doubt.id}/accept`, { answerId: best.id });
    assert.equal((await helperB.get('/api/notifications/unread-count')).body.unread, 1);
  });

  test('accepting another answer replaces the first; null clears it', async () => {
    const asker = await h.registerStudent(ctx.app);
    const helperA = await h.registerStudent(ctx.app);
    const helperB = await h.registerStudent(ctx.app);
    const { doubt, answer: a } = await doubtWithAnswer(asker, helperA);
    await h.join(helperB, 'CN');
    const b = (await h.send(helperB, 'post', `/api/doubts/${doubt.id}/answers`, { body: 'Another answer' })).body.answer;

    await h.send(asker, 'patch', `/api/doubts/${doubt.id}/accept`, { answerId: a.id });
    let res = await h.send(asker, 'patch', `/api/doubts/${doubt.id}/accept`, { answerId: b.id });
    assert.equal(res.body.doubt.acceptedAnswerId, b.id);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM accepted_answers').get().n, 1);

    res = await h.send(asker, 'patch', `/api/doubts/${doubt.id}/accept`, { answerId: null });
    assert.equal(res.body.doubt.acceptedAnswerId, null);
    assert.ok(res.body.answers.every((x) => !x.isAccepted));
  });

  test('a professor may accept, another student may not', async () => {
    const asker = await h.registerStudent(ctx.app);
    const helper = await h.registerStudent(ctx.app);
    const other = await h.registerStudent(ctx.app);
    const prof = await h.loginProfessor(ctx.app, ctx.db);
    const { doubt, answer } = await doubtWithAnswer(asker, helper);

    const denied = await h.send(other, 'patch', `/api/doubts/${doubt.id}/accept`, { answerId: answer.id });
    assert.equal(denied.status, 403);
    const allowed = await h.send(prof, 'patch', `/api/doubts/${doubt.id}/accept`, { answerId: answer.id });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.doubt.canAccept, true);
  });

  test('an answer that does not belong to the doubt cannot be accepted', async () => {
    const asker = await h.registerStudent(ctx.app);
    const helper = await h.registerStudent(ctx.app);
    const first = await doubtWithAnswer(asker, helper);
    const other = (await h.postDoubt(asker, 'CN', { title: 'A second, different question' })).body.doubt;
    const res = await h.send(asker, 'patch', `/api/doubts/${other.id}/accept`, { answerId: first.answer.id });
    assert.equal(res.status, 404);
  });

  test('the doubt list shows which doubts have an accepted answer', async () => {
    const asker = await h.registerStudent(ctx.app);
    const helper = await h.registerStudent(ctx.app);
    const { doubt, answer } = await doubtWithAnswer(asker, helper);
    await h.send(asker, 'patch', `/api/doubts/${doubt.id}/accept`, { answerId: answer.id });
    const list = (await asker.get('/api/subjects/CN/doubts')).body.doubts;
    assert.equal(list.find((d) => d.id === doubt.id).acceptedAnswerId, answer.id);
  });
});
