/**
 * Subject routes: dashboard cards, room details, joining/leaving a room,
 * listing a room's doubts (with tag filter), posting a new doubt with tags,
 * the room's tag list and the professor-only insights.
 */
const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { HttpError } = require('../middleware/errors');
const { clean, validateDoubt, validateTags, hasErrors } = require('../utils/validate');
const { DOUBT_SELECT, formatDoubt } = require('../services/doubtQueries');
const { publishRoomChange } = require('../services/events');

const router = express.Router();
router.use(requireAuth);

/** Finds a subject by its code (e.g. "CN") or replies 404. */
function findSubject(db, code) {
  const subject = db.prepare('SELECT * FROM subjects WHERE code = ?').get(clean(code));
  if (!subject) throw new HttpError(404, 'Subject not found.');
  return subject;
}

function isMember(db, userId, subjectId) {
  return !!db
    .prepare('SELECT 1 FROM subject_participants WHERE user_id = ? AND subject_id = ?')
    .get(userId, subjectId);
}

// GET /api/subjects — all subject cards with live counts from the database
router.get('/', (req, res) => {
  const rows = req.app.locals.db
    .prepare(
      `SELECT s.id, s.code, s.name, s.description,
              (SELECT COUNT(*) FROM subject_participants p WHERE p.subject_id = s.id) AS participant_count,
              (SELECT COUNT(*) FROM doubts d WHERE d.subject_id = s.id AND d.status = 'unanswered') AS unanswered_count,
              (SELECT COUNT(*) FROM doubts d WHERE d.subject_id = s.id AND d.status <> 'resolved') AS unresolved_count,
              (SELECT COUNT(*) FROM doubts d WHERE d.subject_id = s.id) AS doubt_count,
              EXISTS (SELECT 1 FROM subject_participants p WHERE p.subject_id = s.id AND p.user_id = ?) AS joined
       FROM subjects s
       ORDER BY s.id`
    )
    .all(req.user.id);

  res.json({
    subjects: rows.map((s) => ({
      code: s.code,
      name: s.name,
      description: s.description,
      participantCount: s.participant_count,
      unansweredCount: s.unanswered_count,
      unresolvedCount: s.unresolved_count,
      doubtCount: s.doubt_count,
      joined: !!s.joined,
    })),
  });
});

// GET /api/subjects/:code — room header + participant list
router.get('/:code', (req, res) => {
  const db = req.app.locals.db;
  const subject = findSubject(db, req.params.code);

  const participants = db
    .prepare(
      `SELECT u.id, u.full_name, u.role, u.class_name, u.division, p.joined_at
       FROM subject_participants p
       JOIN users u ON u.id = p.user_id
       WHERE p.subject_id = ?
       ORDER BY CASE u.role WHEN 'professor' THEN 0 ELSE 1 END, u.full_name COLLATE NOCASE`
    )
    .all(subject.id);

  res.json({
    subject: { code: subject.code, name: subject.name, description: subject.description },
    joined: isMember(db, req.user.id, subject.id),
    participantCount: participants.length,
    participants: participants.map((p) => ({
      id: p.id,
      fullName: p.full_name,
      role: p.role,
      className: p.class_name,
      division: p.division,
      isYou: p.id === req.user.id,
    })),
  });
});

// POST /api/subjects/:code/join — join the room (joining twice is harmless)
router.post('/:code/join', (req, res) => {
  const db = req.app.locals.db;
  const subject = findSubject(db, req.params.code);
  db.prepare('INSERT OR IGNORE INTO subject_participants (user_id, subject_id) VALUES (?, ?)').run(
    req.user.id,
    subject.id
  );
  const count = db.prepare('SELECT COUNT(*) AS n FROM subject_participants WHERE subject_id = ?').get(subject.id).n;
  publishRoomChange(req.app, subject.code, 'participants-changed');
  res.json({ joined: true, participantCount: count });
});

// DELETE /api/subjects/:code/join — leave the room (your doubts stay visible)
router.delete('/:code/join', (req, res) => {
  const db = req.app.locals.db;
  const subject = findSubject(db, req.params.code);
  db.prepare('DELETE FROM subject_participants WHERE user_id = ? AND subject_id = ?').run(req.user.id, subject.id);
  const count = db.prepare('SELECT COUNT(*) AS n FROM subject_participants WHERE subject_id = ?').get(subject.id).n;
  publishRoomChange(req.app, subject.code, 'participants-changed');
  res.json({ joined: false, participantCount: count });
});

// GET /api/subjects/:code/doubts?status=all|unresolved|unanswered|answered|resolved&q=keyword&tag=Unit 3
router.get('/:code/doubts', (req, res) => {
  const db = req.app.locals.db;
  const subject = findSubject(db, req.params.code);

  const where = ['d.subject_id = ?'];
  const params = [subject.id];

  const status = clean(req.query.status) || 'all';
  if (['unanswered', 'answered', 'resolved'].includes(status)) {
    where.push('d.status = ?');
    params.push(status);
  } else if (status === 'unresolved') {
    where.push("d.status <> 'resolved'");
  } else if (status !== 'all') {
    throw new HttpError(400, 'Unknown status filter.');
  }

  const q = clean(req.query.q).slice(0, 100);
  if (q) {
    // Escape LIKE wildcards so "%" or "_" typed by the user are matched literally.
    const pattern = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    where.push("(d.title LIKE ? ESCAPE '\\' OR d.description LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }

  const tag = clean(req.query.tag).slice(0, 24);
  if (tag) {
    where.push(
      'EXISTS (SELECT 1 FROM doubt_tags dt JOIN tags t ON t.id = dt.tag_id WHERE dt.doubt_id = d.id AND t.name = ?)'
    );
    params.push(tag); // tags.name is COLLATE NOCASE, so "unit 3" matches "Unit 3"
  }

  const rows = db
    .prepare(`${DOUBT_SELECT} WHERE ${where.join(' AND ')} ORDER BY d.created_at DESC, d.id DESC LIMIT 200`)
    .all(...params);

  res.json({ doubts: rows.map((row) => formatDoubt(row, req.user)) });
});

// POST /api/subjects/:code/doubts — ask a new doubt in this room
router.post('/:code/doubts', (req, res) => {
  const db = req.app.locals.db;
  const subject = findSubject(db, req.params.code);

  if (!isMember(db, req.user.id, subject.id)) {
    throw new HttpError(403, 'Join this subject room before asking a doubt.');
  }

  // Only title, description and tags come from the form. Author, class, division
  // and subject come from the session and the URL — never from the browser body.
  const body = req.body || {};
  const { data, errors } = validateDoubt(body);
  const { data: tags, errors: tagErrors } = validateTags(body.tags);
  Object.assign(errors, tagErrors);
  if (hasErrors(errors)) throw new HttpError(400, 'Please fix the highlighted fields.', errors);

  // The doubt and its tags are saved together, or not at all.
  const id = db.transaction(() => {
    const doubtId = db
      .prepare('INSERT INTO doubts (subject_id, author_id, title, description) VALUES (?, ?, ?, ?)')
      .run(subject.id, req.user.id, data.title, data.description).lastInsertRowid;

    const addTag = db.prepare('INSERT OR IGNORE INTO tags (subject_id, name) VALUES (?, ?)');
    const findTag = db.prepare('SELECT id FROM tags WHERE subject_id = ? AND name = ?');
    const link = db.prepare('INSERT OR IGNORE INTO doubt_tags (doubt_id, tag_id) VALUES (?, ?)');
    for (const name of tags) {
      addTag.run(subject.id, name); // an existing tag keeps its original spelling
      link.run(doubtId, findTag.get(subject.id, name).id);
    }
    return doubtId;
  })();

  const row = db.prepare(`${DOUBT_SELECT} WHERE d.id = ?`).get(id);
  publishRoomChange(req.app, subject.code, 'doubt-created', Number(id));
  res.status(201).json({ doubt: formatDoubt(row, req.user) });
});

// GET /api/subjects/:code/tags — tags used in this room, most used first
router.get('/:code/tags', (req, res) => {
  const db = req.app.locals.db;
  const subject = findSubject(db, req.params.code);
  const tags = db
    .prepare(
      `SELECT t.name, COUNT(dt.doubt_id) AS doubts
       FROM tags t JOIN doubt_tags dt ON dt.tag_id = t.id
       WHERE t.subject_id = ?
       GROUP BY t.id
       ORDER BY doubts DESC, t.name COLLATE NOCASE
       LIMIT 50`
    )
    .all(subject.id);
  res.json({ tags: tags.map((t) => ({ name: t.name, doubts: t.doubts })) });
});

// GET /api/subjects/:code/insights — professors only: where students struggle
router.get('/:code/insights', requireRole('professor'), (req, res) => {
  const db = req.app.locals.db;
  const subject = findSubject(db, req.params.code);

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(status = 'unanswered'), 0) AS unanswered,
              COALESCE(SUM(status = 'answered'), 0)   AS answered,
              COALESCE(SUM(status = 'resolved'), 0)   AS resolved
       FROM doubts WHERE subject_id = ?`
    )
    .get(subject.id);

  // Average minutes from asking a doubt to its first answer.
  const timing = db
    .prepare(
      `SELECT AVG((julianday(first_at) - julianday(created_at)) * 1440) AS avg_minutes, COUNT(*) AS answered
       FROM (SELECT d.created_at,
                    (SELECT MIN(a.created_at) FROM answers a WHERE a.doubt_id = d.id) AS first_at
             FROM doubts d WHERE d.subject_id = ?)
       WHERE first_at IS NOT NULL`
    )
    .get(subject.id);

  const professorAnswered = db
    .prepare(
      `SELECT COUNT(*) AS n FROM doubts d
       WHERE d.subject_id = ? AND EXISTS (
         SELECT 1 FROM answers a JOIN users u ON u.id = a.author_id
         WHERE a.doubt_id = d.id AND u.role = 'professor')`
    )
    .get(subject.id).n;

  const accepted = db
    .prepare('SELECT COUNT(*) AS n FROM accepted_answers aa JOIN doubts d ON d.id = aa.doubt_id WHERE d.subject_id = ?')
    .get(subject.id).n;

  // Most-asked topics: GROUP BY tag with counts per status.
  const topTags = db
    .prepare(
      `SELECT t.name, COUNT(*) AS doubts,
              SUM(d.status = 'unanswered') AS unanswered,
              SUM(d.status <> 'resolved')  AS open
       FROM tags t
       JOIN doubt_tags dt ON dt.tag_id = t.id
       JOIN doubts d      ON d.id = dt.doubt_id
       WHERE t.subject_id = ?
       GROUP BY t.id
       ORDER BY doubts DESC, t.name COLLATE NOCASE
       LIMIT 8`
    )
    .all(subject.id);

  const untagged = db
    .prepare('SELECT COUNT(*) AS n FROM doubts d WHERE d.subject_id = ? AND NOT EXISTS (SELECT 1 FROM doubt_tags dt WHERE dt.doubt_id = d.id)')
    .get(subject.id).n;

  const waiting = db
    .prepare(
      `SELECT id, title, created_at FROM doubts
       WHERE subject_id = ? AND status = 'unanswered'
       ORDER BY created_at ASC, id ASC LIMIT 5`
    )
    .all(subject.id);

  res.json({
    subject: { code: subject.code, name: subject.name },
    totals: { ...totals, acceptedAnswers: accepted, professorAnswered },
    avgFirstAnswerMinutes: timing.answered ? Math.round(timing.avg_minutes) : null,
    topTags: topTags.map((t) => ({ name: t.name, doubts: t.doubts, unanswered: t.unanswered, open: t.open })),
    untagged,
    oldestUnanswered: waiting.map((d) => ({ id: d.id, title: d.title, createdAt: d.created_at })),
  });
});

module.exports = router;
