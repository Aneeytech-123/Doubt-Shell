/**
 * Subject doubt room — the main page of DoubtBridge.
 *   Left:   participants of this room
 *   Middle: unresolved (open) doubts with a quick-answer box
 *   Right:  all doubts with search + status and tag filters; click one to open its discussion
 * Extras: upvotes and accepted answers in the discussion, live updates through
 * Server-Sent Events, and an insights panel for professors.
 */
(async () => {
  const { el, icon, api } = DB;
  const code = decodeURIComponent(location.pathname.split('/').pop());

  const state = {
    user: null,
    joined: false,
    filter: 'all',
    query: '',
    tag: '',          // active tag filter ('' = none)
    tags: [],         // tags used in this room, most used first
    drafts: {},       // unsent answer text, kept when the lists re-render
    openDoubtId: null,
  };

  const $ = (id) => document.getElementById(id);
  const roomAlert = $('room-alert');

  state.user = await DB.renderNav(null);
  if (state.user.role === 'professor') $('insights-btn').classList.remove('hidden');

  // ---------------------------------------------------------------
  // Small building blocks
  // ---------------------------------------------------------------
  function byline(author, createdAt) {
    return el('div', { class: 'byline' },
      DB.avatar(author, true),
      el('strong', { text: author.fullName }),
      DB.rolePill(author),
      el('span', { 'aria-hidden': 'true', text: '·' }),
      DB.timeEl(createdAt)
    );
  }

  const replies = (n) => `${n} ${n === 1 ? 'reply' : 'replies'}`;

  function emptyState(iconName, text) {
    return el('div', { class: 'empty' }, icon(iconName), el('p', { text }));
  }

  /** Clickable tag chips; clicking one filters the "All doubts" column by that tag. */
  function tagRow(tags) {
    if (!tags || !tags.length) return null;
    return el('div', { class: 'tag-row' }, tags.map((t) => DB.tagChip(t, () => filterByTag(t))));
  }

  /** A textarea whose text survives re-rendering (e.g. when a live update arrives). */
  function draftArea(key, attrs) {
    const textarea = el('textarea', { ...attrs, 'data-draft-key': key });
    textarea.value = state.drafts[key] || '';
    textarea.addEventListener('input', () => { state.drafts[key] = textarea.value; });
    return textarea;
  }

  /** Re-renders without losing the user's place: keeps focus and cursor in the box they were typing in. */
  async function keepingFocus(task) {
    const active = document.activeElement;
    const key = active && active.dataset ? active.dataset.draftKey : null;
    const selection = key ? [active.selectionStart, active.selectionEnd] : null;
    await task();
    if (key) {
      const again = document.querySelector(`[data-draft-key="${key}"]`);
      if (again) {
        again.focus();
        again.setSelectionRange(...selection);
      }
    }
  }

  // ---------------------------------------------------------------
  // Room header + participants (left column)
  // ---------------------------------------------------------------
  async function loadRoom() {
    const data = await api(`/api/subjects/${encodeURIComponent(code)}`);
    state.joined = data.joined;
    const s = data.subject;

    document.title = `${s.code} Doubt Room — DoubtBridge`;
    $('room-code').textContent = s.code;
    $('crumb-code').textContent = s.code;
    $('room-name').textContent = s.name;
    $('room-desc').textContent = s.description;
    $('ask-subject').textContent = `${s.code} — ${s.name}`;
    const u = state.user;
    $('ask-author').textContent = u.role === 'student' ? `${u.fullName} (${u.className}-${u.division})` : u.fullName;

    // Join / leave controls
    const joinBtn = $('join-btn');
    joinBtn.disabled = false;
    joinBtn.replaceChildren(icon(state.joined ? 'door-closed' : 'door-open'), state.joined ? 'Leave room' : 'Join room');
    joinBtn.className = `btn ${state.joined ? 'btn-danger-outline' : 'btn-secondary'}`;
    $('ask-btn').disabled = false;
    $('join-banner').classList.toggle('hidden', state.joined);

    // Participants list
    $('participant-count').textContent = data.participantCount;
    $('tab-count-participants').textContent = data.participantCount;
    const body = $('participants-body');
    if (data.participants.length === 0) {
      body.replaceChildren(emptyState('users', 'No one has joined yet. Be the first!'));
    } else {
      const profs = data.participants.filter((p) => p.role === 'professor');
      const students = data.participants.filter((p) => p.role === 'student');
      const person = (p) =>
        el('li', { class: 'participant' },
          DB.avatar(p),
          el('div', {},
            el('div', { class: 'participant-name' }, p.fullName, p.isYou ? el('span', { class: 'you-tag', text: '(you)' }) : null),
            el('div', { class: 'participant-sub', text: p.role === 'professor' ? 'Professor' : `Student · ${p.className}-${p.division}` })
          )
        );
      const group = (title, list) =>
        list.length
          ? [el('h3', { class: 'participant-group-title', text: `${title} (${list.length})` }), el('ul', { class: 'participant-list' }, list.map(person))]
          : [];
      body.replaceChildren(...group('Professors', profs), ...group('Students', students));
    }
    DB.refreshIcons();
  }

  async function toggleJoin(button) {
    try {
      await DB.withBusy(button, state.joined ? 'Leaving…' : 'Joining…', () =>
        api(`/api/subjects/${encodeURIComponent(code)}/join`, { method: state.joined ? 'DELETE' : 'POST' })
      );
      DB.toast(state.joined ? 'You left the room.' : 'You joined the room!');
      await loadRoom();
      await refreshDoubts(); // answer buttons depend on membership
    } catch (err) {
      DB.toast(err.message, true);
    }
  }

  $('join-btn').addEventListener('click', (e) => toggleJoin(e.currentTarget));
  $('banner-join-btn').addEventListener('click', (e) => toggleJoin(e.currentTarget));

  // ---------------------------------------------------------------
  // Middle column: unresolved doubts
  // ---------------------------------------------------------------
  function doubtCard(d) {
    const draftKey = `quick-${d.id}`;
    const answerArea = el('form', { class: `quick-answer${state.drafts[draftKey] ? '' : ' hidden'}`, novalidate: true });
    const textarea = draftArea(draftKey, { name: 'body', rows: '3', maxlength: '5000', placeholder: 'Write a helpful answer…', 'aria-label': `Answer to: ${d.title}` });
    const submit = el('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, icon('send'), 'Post answer');
    answerArea.append(textarea, el('div', { class: 'row' },
      el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => { answerArea.classList.add('hidden'); delete state.drafts[draftKey]; textarea.value = ''; } }, 'Cancel'),
      submit));
    answerArea.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (textarea.value.trim().length < 2) return DB.toast('Answer must be at least 2 characters.', true);
      try {
        await DB.withBusy(submit, 'Posting…', () =>
          api(`/api/doubts/${d.id}/answers`, { method: 'POST', body: { body: textarea.value } })
        );
        delete state.drafts[draftKey];
        DB.toast('Answer posted.');
        refreshDoubts();
      } catch (err) {
        DB.toast(err.message, true);
      }
    });

    const actions = el('div', { class: 'room-actions' });
    if (state.joined) {
      actions.append(el('button', {
        class: 'btn btn-secondary btn-sm', type: 'button',
        onclick: () => { answerArea.classList.toggle('hidden'); textarea.focus(); },
      }, icon('message-square'), 'Answer'));
    }
    actions.append(el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => openDiscussion(d.id) }, 'View discussion'));
    if (d.canResolve) {
      actions.append(el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: (e) => setResolved(d.id, true, e.currentTarget) }, icon('circle-check'), 'Mark resolved'));
    }

    return el('article', { class: `card doubt-card is-${d.status}` },
      el('div', { class: 'doubt-top' }, DB.statusPill(d.status), el('span', { class: 'small muted', text: d.subject.code })),
      el('h3', {}, el('button', { type: 'button', onclick: () => openDiscussion(d.id), text: d.title })),
      el('p', { class: 'doubt-desc', text: d.description }),
      tagRow(d.tags),
      byline(d.author, d.createdAt),
      el('div', { class: 'doubt-footer' },
        el('span', { class: 'meta' }, icon('message-square'), replies(d.replyCount),
          d.acceptedAnswerId ? el('span', { class: 'accepted-meta' }, icon('badge-check'), 'Accepted answer') : null),
        actions),
      answerArea
    );
  }

  async function loadUnresolved() {
    const { doubts } = await api(`/api/subjects/${encodeURIComponent(code)}/doubts?status=unresolved`);
    // Doubts with no replies first, then the rest (each group newest first)
    doubts.sort((a, b) => (a.status === b.status ? 0 : a.status === 'unanswered' ? -1 : 1));
    $('unresolved-count').textContent = doubts.length;
    $('tab-count-unresolved').textContent = doubts.length;
    $('unresolved-body').replaceChildren(
      ...(doubts.length ? doubts.map(doubtCard) : [emptyState('circle-check', 'No open doubts here. Everything is resolved!')])
    );
    DB.refreshIcons();
  }

  // ---------------------------------------------------------------
  // Right column: all doubts with search and filters
  // ---------------------------------------------------------------
  async function loadAll() {
    const params = new URLSearchParams({ status: state.filter });
    if (state.query) params.set('q', state.query);
    if (state.tag) params.set('tag', state.tag);
    const { doubts } = await api(`/api/subjects/${encodeURIComponent(code)}/doubts?${params}`);

    $('all-count').textContent = doubts.length;
    $('tab-count-all').textContent = doubts.length;
    const list = el('ul', { class: 'doubt-list' }, doubts.map((d) =>
      el('li', { class: 'doubt-item' },
        el('button', { type: 'button', onclick: () => openDiscussion(d.id) },
          DB.statusPill(d.status),
          el('span', { class: 'title', text: d.title }),
          el('span', { class: 'sub' },
            el('span', { text: d.author.fullName }),
            el('span', {}, icon('message-square'), replies(d.replyCount)),
            d.acceptedAnswerId ? el('span', { class: 'accepted-meta' }, icon('badge-check'), 'Accepted') : null,
            el('span', {}, icon('clock'), DB.timeAgo(d.createdAt))),
          d.tags.length ? el('span', { class: 'tag-row' }, d.tags.map((t) => DB.tagChip(t))) : null
        ))
    ));
    const filtered = state.query || state.filter !== 'all' || state.tag;
    const emptyText = filtered ? 'No doubts match your search.' : 'No doubts yet. Ask the first one!';
    $('all-body').replaceChildren(doubts.length ? list : emptyState('inbox', emptyText));
    DB.refreshIcons();
  }

  document.querySelectorAll('.chip[data-filter]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.filter = chip.dataset.filter;
      document.querySelectorAll('.chip[data-filter]').forEach((c) => c.setAttribute('aria-pressed', String(c === chip)));
      loadAll().catch((err) => DB.toast(err.message, true));
    });
  });

  let searchTimer;
  $('search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = e.target.value.trim();
      loadAll().catch((err) => DB.toast(err.message, true));
    }, 250); // wait until the user stops typing
  });

  // ---------------------------------------------------------------
  // Tags: suggestions for the Ask form and filter chips for the right column
  // ---------------------------------------------------------------
  async function loadTags() {
    const { tags } = await api(`/api/subjects/${encodeURIComponent(code)}/tags`);
    state.tags = tags;
    $('tag-suggestions').replaceChildren(...tags.map((t) => el('option', { value: t.name })));
    renderTagFilter();
  }

  function renderTagFilter() {
    const box = $('tag-filter');
    const names = state.tags.slice(0, 8).map((t) => t.name);
    if (state.tag && !names.some((n) => n.toLowerCase() === state.tag.toLowerCase())) names.unshift(state.tag);
    if (!names.length) return box.replaceChildren();
    box.replaceChildren(
      el('span', { class: 'small muted tag-filter-label' }, icon('tag'), 'Tags:'),
      ...names.map((name) => {
        const active = name.toLowerCase() === state.tag.toLowerCase();
        return el('button', {
          class: 'chip chip-tag', type: 'button', 'aria-pressed': String(active),
          onclick: () => filterByTag(active ? '' : name),
        }, name);
      })
    );
    DB.refreshIcons();
  }

  function filterByTag(tag) {
    state.tag = tag;
    renderTagFilter();
    if (discussion.open) discussion.close();
    if (tag) selectTab('all');
    loadAll().catch((err) => DB.toast(err.message, true));
  }

  async function refreshDoubts() {
    await keepingFocus(async () => {
      await Promise.all([loadUnresolved(), loadAll(), loadTags()]);
      if (state.openDoubtId) await openDiscussion(state.openDoubtId, true);
    });
  }

  async function setResolved(id, resolved, button) {
    try {
      await DB.withBusy(button, resolved ? 'Resolving…' : 'Reopening…', () =>
        api(`/api/doubts/${id}/resolve`, { method: 'PATCH', body: { resolved } })
      );
      DB.toast(resolved ? 'Doubt marked as resolved.' : 'Doubt reopened.');
      refreshDoubts();
    } catch (err) {
      DB.toast(err.message, true);
    }
  }

  // ---------------------------------------------------------------
  // Discussion dialog
  // ---------------------------------------------------------------
  const discussion = $('discussion-dialog');

  async function openDiscussion(id, keepScroll) {
    let data;
    try {
      data = await api(`/api/doubts/${id}`);
    } catch (err) {
      DB.toast(err.message, true);
      return;
    }
    const { doubt: d, answers } = data;
    if (d.subject.code.toUpperCase() !== code.toUpperCase()) {
      // The doubt belongs to another room: go there instead
      window.location.href = `/subjects/${encodeURIComponent(d.subject.code)}?doubt=${d.id}`;
      return;
    }
    state.openDoubtId = d.id;

    $('discussion-status').replaceChildren(DB.statusPill(d.status));

    const question = el('section', { class: 'discussion-question' },
      byline(d.author, d.createdAt),
      el('h3', { text: d.title }),
      el('p', { class: 'doubt-desc', text: d.description }),
      tagRow(d.tags),
      d.status === 'resolved'
        ? el('div', { class: 'alert alert-success' }, icon('circle-check'),
            el('span', { text: `Resolved${d.resolvedBy ? ` by ${d.resolvedBy}` : ''} on ${DB.formatDate(d.resolvedAt)}` }))
        : null
    );

    const answerNodes = answers.map((a) => {
      const votes = `${a.votes} ${a.votes === 1 ? 'vote' : 'votes'}`;
      const voteHelp = a.isMine ? 'You cannot upvote your own answer'
        : !state.joined ? 'Join the room to vote'
        : a.votedByMe ? 'Remove your upvote' : 'Upvote this answer';
      const voteBtn = el('button', {
        class: 'vote-btn', type: 'button', 'aria-pressed': String(a.votedByMe),
        disabled: a.isMine || !state.joined, title: voteHelp,
        'aria-label': `${a.votedByMe ? 'Remove upvote' : 'Upvote'} (${votes})`,
        onclick: (e) => toggleVote(d.id, a, e.currentTarget),
      }, icon('thumbs-up'), el('span', { text: String(a.votes) }));

      const controls = el('div', { class: 'answer-actions' }, voteBtn);
      if (d.canAccept) {
        controls.append(el('button', {
          class: `btn btn-sm ${a.isAccepted ? 'btn-ghost' : 'btn-secondary'}`, type: 'button',
          onclick: (e) => setAccepted(d.id, a.isAccepted ? null : a.id, e.currentTarget),
        }, icon(a.isAccepted ? 'undo-2' : 'badge-check'), a.isAccepted ? 'Undo accept' : 'Accept answer'));
      }

      return el('article', { class: `answer${a.author.role === 'professor' ? ' from-professor' : ''}${a.isAccepted ? ' is-accepted' : ''}` },
        DB.avatar(a.author),
        el('div', { class: 'answer-bubble' },
          el('div', { class: 'answer-meta' },
            el('strong', { text: a.author.fullName }),
            DB.rolePill(a.author),
            a.isAccepted ? el('span', { class: 'pill pill-accepted' }, icon('badge-check'), 'Accepted answer') : null,
            el('time', { datetime: a.createdAt, text: DB.formatDate(a.createdAt) })),
          el('div', { class: 'answer-body', text: a.body }),
          controls
        ));
    });

    let replyArea;
    if (state.joined) {
      const draftKey = `reply-${d.id}`;
      const textarea = draftArea(draftKey, { id: 'reply-input', name: 'body', rows: '4', maxlength: '5000', placeholder: 'Write your reply…' });
      const submit = el('button', { class: 'btn btn-primary', type: 'submit' }, icon('send'), 'Post reply');
      replyArea = el('form', { class: 'reply-box', novalidate: true },
        el('label', { for: 'reply-input', class: 'small', text: 'Your reply' }),
        textarea,
        el('div', { class: 'row' }, el('span', { class: 'small muted', text: `Replying as ${state.user.fullName}` }), submit));
      replyArea.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (textarea.value.trim().length < 2) return DB.toast('Reply must be at least 2 characters.', true);
        try {
          await DB.withBusy(submit, 'Posting…', () =>
            api(`/api/doubts/${d.id}/answers`, { method: 'POST', body: { body: textarea.value } })
          );
          delete state.drafts[draftKey];
          DB.toast('Reply posted.');
          refreshDoubts();
        } catch (err) {
          DB.toast(err.message, true);
        }
      });
    } else {
      replyArea = el('div', { class: 'alert alert-info' }, icon('door-open'), el('span', { text: 'Join this room to reply to the discussion.' }));
    }

    const body = $('discussion-body');
    const scroll = body.scrollTop;
    body.replaceChildren(
      question,
      el('h4', { class: 'answers-title' }, icon('message-square'), `Answers (${answers.length})`),
      answers.length ? el('div', {}, answerNodes) : el('p', { class: 'muted small', text: 'No answers yet. Be the first to help!' }),
      replyArea
    );

    const foot = $('discussion-foot');
    foot.replaceChildren();
    if (d.canResolve) {
      const resolved = d.status === 'resolved';
      foot.append(el('button', {
        class: `btn ${resolved ? 'btn-secondary' : 'btn-success'}`, type: 'button',
        onclick: (e) => setResolved(d.id, !resolved, e.currentTarget),
      }, icon(resolved ? 'rotate-ccw' : 'circle-check'), resolved ? 'Reopen doubt' : 'Mark as resolved'));
    }
    foot.append(el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => discussion.close() }, 'Close'));
    foot.classList.toggle('hidden', false);

    DB.refreshIcons();
    if (!discussion.open) discussion.showModal();
    if (keepScroll) body.scrollTop = scroll;
  }

  async function toggleVote(doubtId, answer, button) {
    try {
      await DB.withBusy(button, '…', () =>
        api(`/api/doubts/${doubtId}/answers/${answer.id}/vote`, { method: answer.votedByMe ? 'DELETE' : 'POST' })
      );
      await openDiscussion(doubtId, true);
    } catch (err) {
      DB.toast(err.message, true);
    }
  }

  async function setAccepted(doubtId, answerId, button) {
    try {
      await DB.withBusy(button, answerId ? 'Accepting…' : 'Undoing…', () =>
        api(`/api/doubts/${doubtId}/accept`, { method: 'PATCH', body: { answerId } })
      );
      DB.toast(answerId ? 'Answer accepted.' : 'Accepted answer cleared.');
      refreshDoubts();
    } catch (err) {
      DB.toast(err.message, true);
    }
  }

  discussion.addEventListener('close', () => {
    state.openDoubtId = null;
    const url = new URL(location.href);
    if (url.searchParams.has('doubt')) {
      url.searchParams.delete('doubt');
      history.replaceState(null, '', url);
    }
  });

  // ---------------------------------------------------------------
  // Ask a Doubt dialog
  // ---------------------------------------------------------------
  const askDialog = $('ask-dialog');
  const askForm = $('ask-form');

  $('ask-btn').addEventListener('click', () => {
    if (!state.joined) {
      DB.toast('Join this room first to ask a doubt.', true);
      $('join-banner').classList.remove('hidden');
      return;
    }
    $('ask-alert').classList.add('hidden');
    DB.clearFieldErrors(askForm);
    askDialog.showModal();
    askForm.elements.title.focus();
  });

  document.querySelectorAll('dialog [data-close]').forEach((btn) =>
    btn.addEventListener('click', () => btn.closest('dialog').close())
  );

  askForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    DB.clearFieldErrors(askForm);
    const values = {
      title: askForm.elements.title.value.trim(),
      description: askForm.elements.description.value.trim(),
      tags: askForm.elements.tags.value.split(',').map((t) => t.trim()).filter(Boolean),
    };
    const errors = {};
    if (values.title.length < 8) errors.title = 'Title must be at least 8 characters.';
    if (values.description.length < 15) errors.description = 'Description must be at least 15 characters.';
    if (values.tags.length > 3) errors.tags = 'Use at most 3 tags.';
    else if (values.tags.some((t) => t.length < 2 || t.length > 24)) errors.tags = 'Each tag must be 2–24 characters.';
    if (Object.keys(errors).length) return DB.showFieldErrors(askForm, errors);

    try {
      await DB.withBusy($('ask-submit'), 'Posting…', () =>
        api(`/api/subjects/${encodeURIComponent(code)}/doubts`, { method: 'POST', body: values })
      );
      askForm.reset();
      askDialog.close();
      DB.toast('Your doubt has been posted.');
      await refreshDoubts();
      selectTab('unresolved');
    } catch (err) {
      DB.showAlert($('ask-alert'), err.message);
      DB.showFieldErrors(askForm, err.details);
    }
  });

  // ---------------------------------------------------------------
  // Mobile / tablet tabs
  // ---------------------------------------------------------------
  function selectTab(name) {
    for (const key of ['participants', 'unresolved', 'all']) {
      $(`tab-${key}`).setAttribute('aria-selected', String(key === name));
      $(`panel-${key}`).classList.toggle('is-active', key === name);
    }
  }
  for (const key of ['participants', 'unresolved', 'all']) {
    $(`tab-${key}`).addEventListener('click', () => selectTab(key));
  }

  // ---------------------------------------------------------------
  // First load
  // ---------------------------------------------------------------
  // ---------------------------------------------------------------
  // Professor insights: where students struggle in this subject
  // ---------------------------------------------------------------
  const insightsDialog = $('insights-dialog');
  const percent = (part, whole) => (whole ? Math.round((part * 100) / whole) : 0);

  function formatMinutes(minutes) {
    if (minutes === null) return '—';
    if (minutes < 60) return `${minutes} min`;
    if (minutes < 60 * 24) return `${(minutes / 60).toFixed(1)} hr`;
    return `${(minutes / (60 * 24)).toFixed(1)} days`;
  }

  function kpi(label, value, sub) {
    return el('div', { class: 'kpi' },
      el('span', { class: 'kpi-value', text: String(value) }),
      el('span', { class: 'kpi-label', text: label }),
      sub ? el('span', { class: 'kpi-sub', text: sub }) : null);
  }

  function renderInsights(data) {
    const t = data.totals;
    const kpis = el('div', { class: 'kpi-grid' },
      kpi('Doubts asked', t.total),
      kpi('Still unanswered', t.unanswered, t.total ? `${percent(t.unanswered, t.total)}% of all` : null),
      kpi('Resolved', t.resolved, t.total ? `${percent(t.resolved, t.total)}% of all` : null),
      kpi('Avg. time to first answer', formatMinutes(data.avgFirstAnswerMinutes)),
      kpi('Answered by a professor', t.professorAnswered, t.total ? `${percent(t.professorAnswered, t.total)}% of all` : null),
      kpi('Accepted answers', t.acceptedAnswers));

    // Bar chart built from plain elements: each bar's width is set with JavaScript
    // (element.style), which the Content-Security-Policy allows.
    let chart;
    if (data.topTags.length) {
      const max = Math.max(...data.topTags.map((tag) => tag.doubts));
      chart = el('ul', { class: 'tag-bars' }, data.topTags.map((tag) => {
        const open = el('span', { class: 'tag-bar-open' });
        const done = el('span', { class: 'tag-bar-done' });
        open.style.width = `${(tag.open / max) * 100}%`;
        done.style.width = `${((tag.doubts - tag.open) / max) * 100}%`;
        return el('li', { class: 'tag-bar' },
          el('div', { class: 'tag-bar-label' },
            DB.tagChip(tag.name, () => { insightsDialog.close(); filterByTag(tag.name); }),
            el('span', { class: 'small muted', text: `${tag.doubts} ${tag.doubts === 1 ? 'doubt' : 'doubts'} · ${tag.open} open` })),
          el('div', { class: 'tag-bar-track', role: 'img', 'aria-label': `${tag.name}: ${tag.doubts} doubts, ${tag.open} still open` }, open, done));
      }));
    } else {
      chart = el('p', { class: 'muted small', text: 'No tagged doubts yet. Students can add tags when they ask a doubt.' });
    }

    const waiting = data.oldestUnanswered.length
      ? el('ol', { class: 'waiting-list' }, data.oldestUnanswered.map((d) =>
          el('li', {},
            el('button', { class: 'linklike', type: 'button', text: d.title, onclick: () => { insightsDialog.close(); openDiscussion(d.id); } }),
            el('span', { class: 'small muted' }, ' · asked ', DB.timeEl(d.createdAt)))))
      : el('p', { class: 'muted small', text: 'Every doubt has at least one answer.' });

    $('insights-body').replaceChildren(
      kpis,
      el('h3', { class: 'insights-title' }, icon('chart-column'), 'Most-asked topics'),
      el('p', { class: 'chart-legend small muted' },
        el('span', { class: 'legend-swatch is-open', 'aria-hidden': 'true' }), 'Still open ',
        el('span', { class: 'legend-swatch is-done', 'aria-hidden': 'true' }), 'Resolved',
        data.untagged ? ` · ${data.untagged} untagged ${data.untagged === 1 ? 'doubt' : 'doubts'}` : ''),
      chart,
      el('h3', { class: 'insights-title' }, icon('hourglass'), 'Waiting longest for an answer'),
      waiting);
    DB.refreshIcons();
  }

  $('insights-btn').addEventListener('click', async (e) => {
    try {
      const data = await DB.withBusy(e.currentTarget, 'Loading…', () => api(`/api/subjects/${encodeURIComponent(code)}/insights`));
      $('insights-heading').textContent = `${data.subject.code} insights`;
      renderInsights(data);
      insightsDialog.showModal();
    } catch (err) {
      DB.toast(err.message, true);
    }
  });

  // ---------------------------------------------------------------
  // Live updates (Server-Sent Events): refresh when someone else changes this room
  // ---------------------------------------------------------------
  const LIVE_TEXT = { live: 'Live', connecting: 'Connecting…', offline: 'Offline — refresh to update' };
  function setLiveStatus(status) {
    const pill = $('live-status');
    pill.className = `live-pill is-${status}`;
    pill.querySelector('.live-text').textContent = LIVE_TEXT[status] || status;
  }

  const pendingActions = new Set();
  let liveTimer;
  function scheduleRefresh(action) {
    pendingActions.add(action);
    clearTimeout(liveTimer);
    liveTimer = setTimeout(async () => {
      const actions = [...pendingActions];
      pendingActions.clear();
      try {
        if (actions.includes('participants-changed') || actions.includes('reconnected')) await loadRoom();
        if (actions.some((a) => a !== 'participants-changed')) await refreshDoubts();
        if (insightsDialog.open && actions.some((a) => a !== 'participants-changed')) {
          renderInsights(await api(`/api/subjects/${encodeURIComponent(code)}/insights`));
        }
      } catch { /* the next update will try again */ }
    }, 300); // several quick changes become one refresh
  }

  let wasDisconnected = false;
  DB.onLive((type, data) => {
    if (type === 'status') {
      setLiveStatus(data.status);
      if (data.status !== 'live') wasDisconnected = true;
    } else if (type === 'ready') {
      setLiveStatus('live');
      // After a reconnect we may have missed changes, so reload everything once.
      if (wasDisconnected) scheduleRefresh('reconnected');
      wasDisconnected = false;
    } else if (type === 'room' && String(data.subject).toUpperCase() === code.toUpperCase()) {
      scheduleRefresh(data.action);
    }
  });

  // ---------------------------------------------------------------
  // First load
  // ---------------------------------------------------------------
  try {
    await loadRoom();
    await Promise.all([loadUnresolved(), loadAll(), loadTags()]);
    wasDisconnected = false; // the first load already has the latest data
    const deepLink = Number(new URLSearchParams(location.search).get('doubt'));
    if (deepLink) openDiscussion(deepLink);
  } catch (err) {
    DB.showAlert(roomAlert, err.message);
  }
})();
