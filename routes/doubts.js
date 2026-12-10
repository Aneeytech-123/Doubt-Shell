/**
 * Doubt routes: discussion view, posting answers, resolving doubts,
 * upvoting answers and marking an accepted answer.
 */
const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { HttpError } = require('../middleware/errors');
const { validateAnswer, toId, hasErrors } = require('../utils/validate');
const { DOUBT_SELECT, formatDoubt, canResolve } = require('../services/doubtQueries');
const { notify } = require('../services/notifications');
const { publishRoomChange } = require('../services/events');

const router = express.Router();
router.use(requireAuth);

function loadDoubt(db, idParam) {
  const id = toId(idParam);
  const row = id && db.prepare(`${DOUBT_SELECT} WHERE d.id = ?`).get(id);
  if (!row) throw new HttpError(404, 'Doubt not found.');
  return row;
}

function isRoomMember(db, userId, subjectCode) {
  return !!db
    .prepare(
      'SELECT 1 FROM subject_participants p JOIN subjects s ON s.id = p.subject_id WHERE p.user_id = ? AND s.code = ?'
    )
    .get(userId, subjectCode);
}

/**
 * All answers to a doubt with their vote counts.
 * Order: the accepted answer first, then the most upvoted, then oldest first.
 */
function listAnswers(db, doubtId, currentUser) {
  return db
    .prepare(
      `SELECT a.id, a.body, a.created_at, a.author_id,
              u.full_name, u.role, u.class_name, u.division,
              (SELECT COUNT(*) FROM answer_votes v WHERE v.answer_id = a.id) AS votes,
              EXISTS (SELECT 1 FROM answer_votes v WHERE v.answer_id = a.id AND v.user_id = ?) AS voted_by_me,
              EXISTS (SELECT 1 FROM accepted_answers aa WHERE aa.answer_id = a.id) AS is_accepted
       FROM answers a JOIN users u ON u.id = a.author_id
       WHERE a.doubt_id = ?
       ORDER BY is_accepted DESC, votes DESC, a.created_at ASC, a.id ASC`
    )
    .all(currentUser.id, doubtId)
    .map((a) => ({
      id: a.id,
      body: a.body,
      createdAt: a.created_at,
      votes: a.votes,
      votedByMe: !!a.voted_by_me,
      isAccepted: !!a.is_accepted,
      isMine: a.author_id === currentUser.id,
      author: {
        id: a.author_id,
        fullName: a.full_name,
        role: a.role,
        className: a.class_name,
        division: a.division,
      },
    }));
}

// GET /api/doubts/:id — full discussion: question + all answers
router.get('/:id', (req, res) => {
  const db = req.app.locals.db;
  const row = loadDoubt(db, req.params.id);
  res.json({ doubt: formatDoubt(row, req.user), answers: listAnswers(db, row.id, req.user) });
});

// POST /api/doubts/:id/answers — reply to a doubt
router.post('/:id/answers', (req, res) => {
  const db = req.app.locals.db;
  const mailer = req.app.locals.mailer;
  const row = loadDoubt(db, req.params.id);

  if (!isRoomMember(db, req.user.id, row.subject_code)) {
    throw new HttpError(403, 'Join this subject room before answering.');
  }

  const { data, errors } = validateAnswer(req.body || {});
  if (hasErrors(errors)) throw new HttpError(400, 'Please fix the highlighted fields.', errors);

  // A transaction makes the answer + status change + notification succeed or fail together.
  const answerId = db.transaction(() => {
    const id = db
      .prepare('INSERT INTO answers (doubt_id, author_id, body) VALUES (?, ?, ?)')
      .run(row.id, req.user.id, data.body).lastInsertRowid;

    db.prepare(
      `UPDATE doubts
       SET status = CASE WHEN status = 'unanswered' THEN 'answered' ELSE status END,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    ).run(row.id);

    // Tell the question's author — unless they answered their own doubt.
    if (row.author_id !== req.user.id) {
      const isProfessor = req.user.role === 'professor';
      notify(db, mailer, {
        userId: row.author_id,
        actorId: req.user.id,
        doubtId: row.id,
        subjectCode: row.subject_code,
        type: isProfessor ? 'professor_answer' : 'answer',
        message: isProfessor
          ? `Professor ${req.user.full_name} responded to your doubt "${row.title}" in ${row.subject_code}.`
          : `${req.user.full_name} answered your doubt "${row.title}" in ${row.subject_code}.`,
        emailSubject: isProfessor ? 'A professor responded to your doubt' : 'New answer to your doubt',
        events: req.app.locals.events,
      });
    }
    return id;
  })();

  const answer = listAnswers(db, row.id, req.user).find((a) => a.id === Number(answerId));
  const updated = db.prepare(`${DOUBT_SELECT} WHERE d.id = ?`).get(row.id);
  publishRoomChange(req.app, row.subject_code, 'answer-posted', row.id);
  res.status(201).json({ answer, doubt: formatDoubt(updated, req.user) });
});

// PATCH /api/doubts/:id/resolve  body: { "resolved": true | false }
router.patch('/:id/resolve', (req, res) => {
  const db = req.app.locals.db;
  const mailer = req.app.locals.mailer;
  const row = loadDoubt(db, req.params.id);

  if (!canResolve(row.author_id, req.user)) {
    throw new HttpError(403, 'Only the person who asked this doubt or a professor can change its status.');
  }

  const resolved = !req.body || req.body.resolved !== false; // default: resolve

  db.transaction(() => {
    if (resolved) {
      db.prepare(
        `UPDATE doubts SET status = 'resolved', resolved_by = ?,
           resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
           updated_at  = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      ).run(req.user.id, row.id);

      if (row.status !== 'resolved' && row.author_id !== req.user.id) {
        notify(db, mailer, {
          userId: row.author_id,
          actorId: req.user.id,
          doubtId: row.id,
          subjectCode: row.subject_code,
          type: 'resolved',
          message: `${req.user.full_name} marked your doubt "${row.title}" as resolved.`,
          emailSubject: 'Your doubt was marked as resolved',
          events: req.app.locals.events,
        });
      }
    } else {
      // Re-open: go back to "answered" if it has replies, otherwise "unanswered".
      db.prepare(
        `UPDATE doubts
         SET status = CASE WHEN (SELECT COUNT(*) FROM answers WHERE doubt_id = doubts.id) > 0
                           THEN 'answered' ELSE 'unanswered' END,
             resolved_by = NULL, resolved_at = NULL,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      ).run(row.id);
    }
  })();

  const updated = db.prepare(`${DOUBT_SELECT} WHERE d.id = ?`).get(row.id);
  publishRoomChange(req.app, row.subject_code, 'doubt-updated', row.id);
  res.json({ doubt: formatDoubt(updated, req.user) });
});

/** Finds an answer that belongs to this doubt, or replies 404. */
function loadAnswer(db, doubtId, answerIdParam) {
  const answerId = toId(answerIdParam);
  const answer = answerId && db.prepare('SELECT id, author_id FROM answers WHERE id = ? AND doubt_id = ?').get(answerId, doubtId);
  if (!answer) throw new HttpError(404, 'Answer not found.');
  return answer;
}

function voteSummary(db, answerId, userId) {
  const { votes } = db.prepare('SELECT COUNT(*) AS votes FROM answer_votes WHERE answer_id = ?').get(answerId);
  const mine = db.prepare('SELECT 1 FROM answer_votes WHERE answer_id = ? AND user_id = ?').get(answerId, userId);
  return { answerId, votes, votedByMe: !!mine };
}

// POST /api/doubts/:id/answers/:answerId/vote — upvote an answer (once per user)
router.post('/:id/answers/:answerId/vote', (req, res) => {
  const db = req.app.locals.db;
  const row = loadDoubt(db, req.params.id);
  const answer = loadAnswer(db, row.id, req.params.answerId);

  if (!isRoomMember(db, req.user.id, row.subject_code)) {
    throw new HttpError(403, 'Join this subject room before voting.');
  }
  if (answer.author_id === req.user.id) throw new HttpError(400, 'You cannot upvote your own answer.');

  // The composite primary key (answer_id, user_id) makes a second vote impossible;
  // OR IGNORE turns a repeated click into a harmless no-op.
  db.prepare('INSERT OR IGNORE INTO answer_votes (answer_id, user_id) VALUES (?, ?)').run(answer.id, req.user.id);
  publishRoomChange(req.app, row.subject_code, 'votes-changed', row.id);
  res.json(voteSummary(db, answer.id, req.user.id));
});

// DELETE /api/doubts/:id/answers/:answerId/vote — take your upvote back
router.delete('/:id/answers/:answerId/vote', (req, res) => {
  const db = req.app.locals.db;
  const row = loadDoubt(db, req.params.id);
  const answer = loadAnswer(db, row.id, req.params.answerId);
  db.prepare('DELETE FROM answer_votes WHERE answer_id = ? AND user_id = ?').run(answer.id, req.user.id);
  publishRoomChange(req.app, row.subject_code, 'votes-changed', row.id);
  res.json(voteSummary(db, answer.id, req.user.id));
});

// PATCH /api/doubts/:id/accept  body: { "answerId": 5 } to accept, { "answerId": null } to clear
router.patch('/:id/accept', (req, res) => {
  const db = req.app.locals.db;
  const mailer = req.app.locals.mailer;
  const row = loadDoubt(db, req.params.id);

  if (!canResolve(row.author_id, req.user)) {
    throw new HttpError(403, 'Only the person who asked this doubt or a professor can accept an answer.');
  }

  const body = req.body || {};
  if (body.answerId === null) {
    db.prepare('DELETE FROM accepted_answers WHERE doubt_id = ?').run(row.id);
  } else {
    const answer = loadAnswer(db, row.id, body.answerId);
    const previous = db.prepare('SELECT answer_id FROM accepted_answers WHERE doubt_id = ?').get(row.id);

    db.transaction(() => {
      // doubt_id is the primary key, so this replaces any earlier accepted answer.
      db.prepare(
        `INSERT INTO accepted_answers (doubt_id, answer_id, accepted_by) VALUES (?, ?, ?)
         ON CONFLICT (doubt_id) DO UPDATE SET answer_id = excluded.answer_id,
           accepted_by = excluded.accepted_by, accepted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
      ).run(row.id, answer.id, req.user.id);

      // Tell the answer's author, unless they accepted their own answer or it was already accepted.
      if (answer.author_id !== req.user.id && (!previous || previous.answer_id !== answer.id)) {
        notify(db, mailer, {
          userId: answer.author_id,
          actorId: req.user.id,
          doubtId: row.id,
          subjectCode: row.subject_code,
          type: 'accepted',
          message: `${req.user.full_name} accepted your answer to "${row.title}" in ${row.subject_code}.`,
          emailSubject: 'Your answer was accepted',
          events: req.app.locals.events,
        });
      }
    })();
  }

  const updated = db.prepare(`${DOUBT_SELECT} WHERE d.id = ?`).get(row.id);
  publishRoomChange(req.app, row.subject_code, 'doubt-updated', row.id);
  res.json({ doubt: formatDoubt(updated, req.user), answers: listAnswers(db, row.id, req.user) });
});

module.exports = router;
