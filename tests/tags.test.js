const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

describe('Tags', () => {
  let ctx;
  beforeEach(() => { ctx = h.makeApp(); });

  test('a doubt can have up to 3 tags; duplicates are ignored and tags come back sorted', async () => {
    const agent = await h.registerStudent(ctx.app);
    await h.join(agent, 'DAA');
    const res = await h.postDoubt(agent, 'DAA', { tags: ['Unit 3', 'exam', 'unit 3'] });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body.doubt.tags, ['exam', 'Unit 3']);
  });

  test('tags can also be sent as a comma-separated string', async () => {
    const agent = await h.registerStudent(ctx.app);
    await h.join(agent, 'DAA');
    const res = await h.postDoubt(agent, 'DAA', { tags: 'Sorting,  Unit 2 ' });
    assert.deepEqual(res.body.doubt.tags, ['Sorting', 'Unit 2']);
  });

  test('more than 3 tags, or tags with odd characters, are rejected', async () => {
    const agent = await h.registerStudent(ctx.app);
    await h.join(agent, 'DAA');
    let res = await h.postDoubt(agent, 'DAA', { tags: ['a1', 'b2', 'c3', 'd4'] });
    assert.equal(res.status, 400);
    assert.ok(res.body.details.tags);
    res = await h.postDoubt(agent, 'DAA', { tags: ['<script>'] });
    assert.equal(res.status, 400);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM doubts').get().n, 0, 'nothing saved on error');
  });

  test('an existing tag keeps its spelling and is shared between doubts', async () => {
    const agent = await h.registerStudent(ctx.app);
    await h.join(agent, 'DAA');
    await h.postDoubt(agent, 'DAA', { tags: ['Unit 3'] });
    const res = await h.postDoubt(agent, 'DAA', { title: 'Another doubt about unit three', tags: ['UNIT 3'] });
    assert.deepEqual(res.body.doubt.tags, ['Unit 3']);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM tags').get().n, 1);
  });

  test('the same tag name in another subject is a separate tag', async () => {
    const agent = await h.registerStudent(ctx.app);
    await h.join(agent, 'DAA');
    await h.join(agent, 'CN');
    await h.postDoubt(agent, 'DAA', { tags: ['Exam'] });
    await h.postDoubt(agent, 'CN', { tags: ['Exam'] });
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM tags').get().n, 2);
    const cnTags = (await agent.get('/api/subjects/CN/tags')).body.tags;
    assert.deepEqual(cnTags, [{ name: 'Exam', doubts: 1 }]);
  });

  test('doubts can be filtered by tag, ignoring case', async () => {
    const agent = await h.registerStudent(ctx.app);
    await h.join(agent, 'DAA');
    await h.postDoubt(agent, 'DAA', { title: 'Merge sort recurrence question', tags: ['Sorting'] });
    await h.postDoubt(agent, 'DAA', { title: 'Dijkstra with negative edges', tags: ['Graphs'] });
    const res = await agent.get('/api/subjects/DAA/doubts?tag=sorting');
    assert.deepEqual(res.body.doubts.map((d) => d.title), ['Merge sort recurrence question']);
  });

  test('the tag list counts doubts per tag, most used first', async () => {
    const agent = await h.registerStudent(ctx.app);
    await h.join(agent, 'DAA');
    await h.postDoubt(agent, 'DAA', { tags: ['Graphs'] });
    await h.postDoubt(agent, 'DAA', { title: 'Second question on graphs', tags: ['Graphs', 'Exam'] });
    const res = await agent.get('/api/subjects/DAA/tags');
    assert.deepEqual(res.body.tags, [{ name: 'Graphs', doubts: 2 }, { name: 'Exam', doubts: 1 }]);
  });
});

describe('Professor insights', () => {
  let ctx;
  beforeEach(() => { ctx = h.makeApp(); });

  test('students cannot open insights', async () => {
    const agent = await h.registerStudent(ctx.app);
    const res = await agent.get('/api/subjects/DAA/insights');
    assert.equal(res.status, 403);
  });

  test('insights summarise doubts by status and tag', async () => {
    const student = await h.registerStudent(ctx.app);
    const prof = await h.loginProfessor(ctx.app, ctx.db);
    await h.join(student, 'DAA');
    await h.join(prof, 'DAA');

    const a = (await h.postDoubt(student, 'DAA', { title: 'Question one about sorting', tags: ['Sorting', 'Exam'] })).body.doubt;
    const b = (await h.postDoubt(student, 'DAA', { title: 'Question two about sorting', tags: ['Sorting'] })).body.doubt;
    await h.postDoubt(student, 'DAA', { title: 'An untagged question here' });

    const answer = (await h.send(prof, 'post', `/api/doubts/${a.id}/answers`, { body: 'Professor explanation' })).body.answer;
    await h.send(student, 'patch', `/api/doubts/${a.id}/accept`, { answerId: answer.id });
    await h.send(student, 'patch', `/api/doubts/${a.id}/resolve`, { resolved: true });

    const res = await prof.get('/api/subjects/DAA/insights');
    assert.equal(res.status, 200);
    const { totals, topTags, untagged, oldestUnanswered, avgFirstAnswerMinutes } = res.body;
    assert.equal(totals.total, 3);
    assert.equal(totals.unanswered, 2);
    assert.equal(totals.resolved, 1);
    assert.equal(totals.professorAnswered, 1);
    assert.equal(totals.acceptedAnswers, 1);
    assert.equal(untagged, 1);
    assert.equal(typeof avgFirstAnswerMinutes, 'number');
    assert.deepEqual(topTags[0], { name: 'Sorting', doubts: 2, unanswered: 1, open: 1 });
    assert.deepEqual(topTags[1], { name: 'Exam', doubts: 1, unanswered: 0, open: 0 });
    assert.equal(oldestUnanswered[0].id, b.id);
  });

  test('an empty room gives zeros, not errors', async () => {
    const prof = await h.loginProfessor(ctx.app, ctx.db);
    const res = await prof.get('/api/subjects/WT/insights');
    assert.equal(res.status, 200);
    assert.equal(res.body.totals.total, 0);
    assert.equal(res.body.avgFirstAnswerMinutes, null);
    assert.deepEqual(res.body.topTags, []);
  });
});
