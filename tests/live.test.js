const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const request = require('supertest');
const h = require('./helpers');
const { canReceive } = require('../services/events');

/** Registers a student with plain requests and returns their session cookie + CSRF token. */
async function studentSession(app, fullName) {
  const start = await request(app).get('/api/session');
  const res = await request(app)
    .post('/api/auth/register/student')
    .set('Cookie', start.headers['set-cookie'][0].split(';')[0])
    .set('X-CSRF-Token', start.body.csrfToken)
    .send({ fullName, className: 'TE', division: 'A', email: h.uniqueEmail('live'), password: h.PASSWORD, confirmPassword: h.PASSWORD });
  assert.equal(res.status, 201);
  return { cookie: res.headers['set-cookie'][0].split(';')[0], csrf: res.body.csrfToken, id: res.body.user.id };
}

/**
 * Opens GET /api/events like a browser's EventSource would and collects
 * the messages. `next(name)` waits for the next message with that event name.
 */
function openStream(port, cookie) {
  return new Promise((resolve, reject) => {
    const req = http.get({ port, path: '/api/events', headers: { Cookie: cookie, Accept: 'text/event-stream' } }, (res) => {
      const messages = [];
      const waiting = [];
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const name = /^event: (.+)$/m.exec(block);
          const data = /^data: (.+)$/m.exec(block);
          if (!name || !data) continue; // retry: line or heartbeat comment
          messages.push({ name: name[1], data: JSON.parse(data[1]) });
          flush();
        }
      });
      function flush() {
        for (let i = waiting.length - 1; i >= 0; i--) {
          const index = messages.findIndex((m) => m.name === waiting[i].name);
          if (index !== -1) waiting.splice(i, 1)[0].resolve(messages.splice(index, 1)[0].data);
        }
      }
      resolve({
        res,
        messages,
        next(name, ms = 2000) {
          return new Promise((done, fail) => {
            const timer = setTimeout(() => fail(new Error(`no "${name}" event within ${ms} ms`)), ms);
            waiting.push({ name, resolve: (d) => { clearTimeout(timer); done(d); } });
            flush();
          });
        },
        close() { req.destroy(); },
      });
    });
    req.on('error', reject);
  });
}

describe('Live updates (Server-Sent Events)', () => {
  let ctx, server, port;
  before(async () => {
    ctx = h.makeApp();
    server = ctx.app.listen(0);
    await new Promise((r) => server.once('listening', r));
    port = server.address().port;
  });
  after(() => new Promise((r) => server.close(r)));

  test('the stream requires login', async () => {
    const res = await request(ctx.app).get('/api/events');
    assert.equal(res.status, 401);
  });

  test('the stream uses text/event-stream and starts with the unread count', async () => {
    const s = await studentSession(ctx.app, 'Stream Student');
    const stream = await openStream(port, s.cookie);
    assert.match(stream.res.headers['content-type'], /^text\/event-stream/);
    assert.deepEqual(await stream.next('ready'), { unread: 0 });
    stream.close();
  });

  test('a new doubt is pushed to everyone watching, with ids only', async () => {
    const asker = await studentSession(ctx.app, 'Asker Student');
    const watcher = await studentSession(ctx.app, 'Watcher Student');
    const stream = await openStream(port, watcher.cookie);
    await stream.next('ready');

    await request(ctx.app).post('/api/subjects/CN/join').set('Cookie', asker.cookie).set('X-CSRF-Token', asker.csrf);
    assert.equal((await stream.next('room')).action, 'participants-changed');

    const posted = await request(ctx.app)
      .post('/api/subjects/CN/doubts')
      .set('Cookie', asker.cookie)
      .set('X-CSRF-Token', asker.csrf)
      .send({ title: 'Live update test question', description: 'Does this reach the other browser?' });
    const event = await stream.next('room');
    assert.equal(event.subject, 'CN');
    assert.equal(event.action, 'doubt-created');
    assert.equal(event.doubtId, posted.body.doubt.id);
    assert.equal(event.title, undefined, 'content is not sent over the stream');
    stream.close();
  });

  test('a notification is pushed only to the person it is for', async () => {
    const asker = await studentSession(ctx.app, 'Notified Student');
    const helper = await studentSession(ctx.app, 'Helper Student');
    const askerStream = await openStream(port, asker.cookie);
    const helperStream = await openStream(port, helper.cookie);
    await askerStream.next('ready');
    await helperStream.next('ready');

    for (const s of [asker, helper]) {
      await request(ctx.app).post('/api/subjects/WT/join').set('Cookie', s.cookie).set('X-CSRF-Token', s.csrf);
    }
    const doubt = (await request(ctx.app)
      .post('/api/subjects/WT/doubts')
      .set('Cookie', asker.cookie)
      .set('X-CSRF-Token', asker.csrf)
      .send({ title: 'Who gets the notification?', description: 'Only the person who asked should.' })).body.doubt;
    await request(ctx.app)
      .post(`/api/doubts/${doubt.id}/answers`)
      .set('Cookie', helper.cookie)
      .set('X-CSRF-Token', helper.csrf)
      .send({ body: 'An answer from the helper' });

    const note = await askerStream.next('notification');
    assert.equal(note.unread, 1);
    assert.equal(note.notificationType, 'answer');
    assert.equal(note.userId, undefined, 'the user id is not echoed back');

    await helperStream.next('room'); // the helper still sees room changes...
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(helperStream.messages.filter((m) => m.name === 'notification').length, 0, '...but not the asker\'s notification');
    askerStream.close();
    helperStream.close();
  });

  test('closing the browser tab stops the subscription', async () => {
    const s = await studentSession(ctx.app, 'Closing Student');
    const before = ctx.app.locals.events.connectionCount;
    const stream = await openStream(port, s.cookie);
    await stream.next('ready');
    assert.equal(ctx.app.locals.events.connectionCount, before + 1);
    stream.close();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(ctx.app.locals.events.connectionCount, before);
  });

  test('personal events are delivered only to their user', () => {
    assert.equal(canReceive({ type: 'room' }, { id: 1 }), true);
    assert.equal(canReceive({ type: 'notification', userId: 1 }, { id: 1 }), true);
    assert.equal(canReceive({ type: 'notification', userId: 2 }, { id: 1 }), false);
  });
});
