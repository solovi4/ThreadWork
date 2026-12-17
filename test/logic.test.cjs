const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../electron/logic.cjs');
const P = require('../electron/prompt.cjs');

const note = (username, body, extra = {}) => ({ author: { username, name: username.toUpperCase() }, body, system: false, created_at: extra.at || '2026-12-10T10:00:00Z', ...extra });
const thread = (...notes) => ({ id: Math.random().toString(36).slice(2), notes });

test('extractKeys: заголовок, ветка в нижнем регистре, без ложных префиксов', () => {
  assert.deepEqual(L.extractKeys('NHQ-6979 TSYS Direct', 'nhq-6979-hq').sort(), ['NHQ-6979']);
  assert.deepEqual(L.extractKeys('NHQ-5981 and NHQ-6886 report').sort(), ['NHQ-5981', 'NHQ-6886']);
  assert.deepEqual(L.extractKeys('NHQ-7012-netevia-core'), ['NHQ-7012']);
  assert.deepEqual(L.extractKeys('no keys here'), []);
});

test('mapMrsToIssues: один MR на несколько задач и несколько MR на задачу', () => {
  const mrs = [
    { id: 1, title: 'NHQ-5981 TC 40, NHQ-6886 ISO filter', source_branch: 'NHQ-5981-hq' },
    { id: 2, title: 'NHQ-5981 tests', source_branch: 'NHQ-5981-hq' },
  ];
  const m = L.mapMrsToIssues(mrs);
  assert.equal(m['NHQ-5981'].length, 2);
  assert.equal(m['NHQ-6886'].length, 1);
});

test('shortRef', () => {
  assert.equal(L.shortRef({ references: { full: 'hq/clients/encytropci.client!3' } }), 'encytropci.client!3');
  assert.equal(L.projectPath({ references: { full: 'hq/hq.tests!334' } }), 'hq/hq.tests');
});

test('authorThreads: todo, waiting, общие заметки, боты, мои треды игнорируются', () => {
  const d = [
    thread(note('oleg', 'fix null', { resolvable: true, resolved: false })),
    thread(note('oleg', 'rename', { resolvable: true, resolved: false }), note('anna', 'done', { resolvable: true, resolved: false, at: '2026-12-11T00:00:00Z' })),
    thread(note('oleg', 'ok', { resolvable: true, resolved: true })),
    thread(note('GitLabDuo', 'consider async', { resolvable: true, resolved: false })),
    thread(note('anna', 'self note', { resolvable: true, resolved: false })),
    thread(note('denis', 'general question', { resolvable: false, at: '2026-12-11T12:00:00Z' })),
    thread(note('obuchynskyi', 'mr-review Summary: approve', { resolvable: false })),
  ];
  const a = L.authorThreads({ discussions: d, approvedBy: ['oleg'], lastCommitAt: '2026-12-12T00:00:00Z', me: 'anna', bots: ['GitLabDuo'] });
  assert.equal(a.state, 'todo');
  assert.equal(a.todo.length, 1);
  assert.equal(a.waiting.length, 1);
  assert.equal(a.general.length, 1);
  assert.equal(a.botOpen.length, 1);
  assert.equal(a.total, 3);
  assert.equal(a.commitAfterLastNote, true);
});

test('authorThreads: находки саморевью (mr-review от моего имени) считаются отдельно', () => {
  const d = [
    thread(note('anna', 'mr-review [major] Logger is injected wrong', { resolvable: true, resolved: false })),
    thread(note('anna', 'mr-review [minor] typo', { resolvable: true, resolved: true })),
    thread(note('anna', 'mr-review Summary (head abc): 1 major', { resolvable: false })),
    thread(note('anna', 'just my note', { resolvable: true, resolved: false })),
  ];
  const a = L.authorThreads({ discussions: d, me: 'anna', bots: [] });
  assert.equal(a.selfFindings.length, 1);
  assert.equal(a.selfFindings[0].severity, 'major');
  assert.equal(a.todo.length, 0);
});

test('authorThreads: Summary ревьюера без замечаний — ревью было, ждёт апрува (hq!968)', () => {
  const d = [
    thread(note('GitLabDuo', 'I finished my review and found nothing to comment on.', { resolvable: false })),
    thread(note('reviewer1', 'mr-review Summary (round 3, head b3e6b23bd5): 0 critical / 0 major / 0 minor / 0 trivial.', { resolvable: false })),
  ];
  const a = L.authorThreads({ discussions: d, approvedBy: [], me: 'anna', bots: ['GitLabDuo'] });
  assert.equal(a.state, 'clean');
  assert.equal(a.general.length, 0); // Summary — не вопрос, на который надо отвечать
  assert.deepEqual(a.reviewers, ['REVIEWER1']);
  assert.equal(L.authorThreads({ discussions: d, approvedBy: ['reviewer1'], me: 'anna', bots: ['GitLabDuo'] }).state, 'approved');
  // моя собственная Summary (саморевью) ревьюером не считается
  const own = [thread(note('anna', 'mr-review Summary (head x): 0 critical', { resolvable: false }))];
  assert.equal(L.authorThreads({ discussions: own, me: 'anna', bots: [] }).state, 'not_reviewed');
});

test('authorThreads: отвеченные замечания саморевью не ждут меня (NHQ-6383)', () => {
  const d = [
    thread(note('anna', 'mr-review [minor] super service', { resolvable: true, resolved: false }), note('anna', 'Done in fbc80fd964', { resolvable: true, resolved: false })),
    thread(note('anna', 'mr-review [major] MSTest V2', { resolvable: true, resolved: false })),
    // ответил кто-то другой — снова ждёт меня
    thread(note('anna', 'mr-review [minor] naming', { resolvable: true, resolved: false }), note('anna', 'fixed'), note('oleg', 'still wrong')),
  ];
  const a = L.authorThreads({ discussions: d, me: 'anna', bots: [] });
  assert.deepEqual(a.selfFindings.map((t) => t.severity), ['major', 'minor']);
  assert.equal(a.selfAnswered.length, 1);
});

test('authorThreads: общая заметка с моим более поздним ответом считается отвеченной', () => {
  const d = [
    thread(note('denis', 'question', { resolvable: false, at: '2026-12-10T00:00:00Z' })),
    thread(note('anna', 'answer', { resolvable: false, at: '2026-12-10T05:00:00Z' })),
  ];
  const a = L.authorThreads({ discussions: d, me: 'anna', bots: [] });
  assert.equal(a.general.length, 0);
  assert.equal(a.state, 'not_reviewed');
});

test('authorThreads: всё решено и есть апрув → approved; без апрува → resolved', () => {
  const d = [thread(note('oleg', 'x', { resolvable: true, resolved: true }))];
  assert.equal(L.authorThreads({ discussions: d, approvedBy: ['oleg'], me: 'anna' }).state, 'approved');
  assert.equal(L.authorThreads({ discussions: d, approvedBy: [], me: 'anna' }).state, 'resolved');
});

test('myReview: состояния по приоритету', () => {
  assert.equal(L.myReview({ discussions: [], me: 'anna' }).state, 'not_reviewed');

  const replied = [thread(note('anna', 'why?', { resolvable: true, resolved: false, at: '2026-12-09T00:00:00Z' }), note('ivan', 'because', { resolvable: true, resolved: false, at: '2026-12-10T00:00:00Z' }))];
  assert.equal(L.myReview({ discussions: replied, me: 'anna', lastCommitAt: '2026-12-08T00:00:00Z' }).state, 'author_replied');

  const waiting = [thread(note('anna', 'fix', { resolvable: true, resolved: false, at: '2026-12-09T00:00:00Z' }))];
  assert.equal(L.myReview({ discussions: waiting, me: 'anna', lastCommitAt: '2026-12-08T00:00:00Z' }).state, 'waiting_author');
  assert.equal(L.myReview({ discussions: waiting, me: 'anna', lastCommitAt: '2026-12-10T00:00:00Z' }).state, 'new_commits');

  const resolved = [thread(note('anna', 'fix', { resolvable: true, resolved: true, at: '2026-12-09T00:00:00Z' }))];
  assert.equal(L.myReview({ discussions: resolved, me: 'anna', lastCommitAt: '2026-12-08T00:00:00Z' }).state, 'resolved_not_approved');

  const appr = [{ username: 'anna', approvedAt: '2026-12-11T00:00:00Z' }];
  const r = L.myReview({ discussions: resolved, approvals: appr, me: 'anna', lastCommitAt: '2026-12-10T00:00:00Z' });
  assert.equal(r.state, 'approved');
  assert.equal(r.needsAction, false);
  // коммит после апрува, а GitLab апрув не сбросил → апрув стоит, только пометка
  const after = L.myReview({ discussions: resolved, approvals: appr, me: 'anna', lastCommitAt: '2026-12-12T00:00:00Z' });
  assert.equal(after.state, 'approved');
  assert.equal(after.commitsAfterApproval, true);
});

test('mrReviewStatus: Summary новее последнего коммита', () => {
  const d = [thread(note('anna', 'mr-review Summary (head abc): 0 critical', { at: '2026-12-10T10:00:00Z' })), thread(note('oleg', 'mr-review [minor] x', { at: '2026-12-11T00:00:00Z' }))];
  assert.equal(L.mrReviewStatus(d, '2026-12-09T00:00:00Z').current, true);
  assert.equal(L.mrReviewStatus(d, '2026-12-12T00:00:00Z').current, false);
  assert.equal(L.mrReviewStatus([], '2026-12-12T00:00:00Z').lastSummaryAt, null);
});

test('время коммита с поясом +04:00 сравнивается с UTC правильно (NHQ-7012)', () => {
  // коммит 13:42+04:00 = 09:42Z, апрув в 09:54Z — коммит раньше апрува, «новых коммитов» нет
  const appr = [{ username: 'anna', approvedAt: '2026-12-14T09:54:49.512Z' }];
  assert.equal(L.myReview({ discussions: [], approvals: appr, lastCommitAt: '2026-12-14T13:42:19.000+04:00', me: 'anna' }).state, 'approved');
  // а коммит 14:00+04:00 = 10:00Z — после апрува (апрув не сброшен — пометка)
  assert.equal(L.myReview({ discussions: [], approvals: appr, lastCommitAt: '2026-12-14T14:00:00.000+04:00', me: 'anna' }).commitsAfterApproval, true);
  assert.equal(L.myReview({ discussions: [], approvals: appr, lastCommitAt: '2026-12-14T13:42:19.000+04:00', me: 'anna' }).commitsAfterApproval, false);
  const d = [thread(note('anna', 'mr-review Summary (head x): ok', { at: '2026-12-14T09:50:00.000Z' }))];
  assert.equal(L.mrReviewStatus(d, '2026-12-14T13:42:19.000+04:00').current, true);
});

test('mergeBlockers', () => {
  assert.deepEqual(L.mergeBlockers({ has_conflicts: true, target_branch: 'dev', detailed_merge_status: 'conflict' }).map((b) => b.code), ['conflict']);
  assert.deepEqual(L.mergeBlockers({ has_conflicts: false, detailed_merge_status: 'need_rebase', target_branch: 'hq' }).map((b) => b.code), ['need_rebase']);
  assert.deepEqual(L.mergeBlockers({ draft: true, detailed_merge_status: 'draft_status' }).map((b) => b.code), ['draft']);
  assert.deepEqual(L.mergeBlockers({ detailed_merge_status: 'mergeable' }), []);
});

test('reviewLevel', () => {
  assert.equal(L.reviewLevel('Code Review Level 1'), 1);
  assert.equal(L.reviewLevel('Pending Review Level 2'), 2);
  assert.equal(L.reviewLevel('В работе'), null);
});

test('statusHints', () => {
  const mrOpen = { state: 'opened', authorUsername: 'anna', draft: false, blockers: [], approvedOk: false };
  assert.deepEqual(L.statusHints({ status: 'В работе', statusCategory: 'indeterminate', assignedToMe: true }, [mrOpen], 'anna').map((h) => h.code), ['needs_review_status']);
  const conflict = { ...mrOpen, approvedOk: true, blockers: [{ code: 'conflict' }] };
  assert.deepEqual(L.statusHints({ status: 'Ready to merge', assignedToMe: true }, [conflict], 'anna').map((h) => h.code), ['ready_but_conflict']);
  assert.deepEqual(L.statusHints({ status: 'Ready to merge', assignedToMe: true }, [mrOpen], 'anna').map((h) => h.code), ['ready_not_approved']);
  const ok = { ...mrOpen, approvedOk: true };
  assert.deepEqual(L.statusHints({ status: 'Code Review Level 1', assignedToMe: true }, [ok], 'anna').map((h) => h.code), ['all_approved']);
  assert.deepEqual(L.statusHints({ status: 'Code Review Level 1', assignedToMe: true }, [], 'anna').map((h) => h.code), ['review_without_mr']);
  assert.deepEqual(L.statusHints({ status: 'Ready for Testing Dev', assignedToMe: true }, [mrOpen], 'anna'), []);
});

test('timeProgress и форматирование', () => {
  const t = L.timeProgress({ originalEstimateSeconds: 4.5 * 3600, timeSpentSeconds: 30.75 * 3600 });
  assert.equal(t.over, true);
  assert.equal(t.percent, 100);
  assert.match(t.label, /\+26ч 15м/);
  assert.equal(L.timeProgress({ originalEstimateSeconds: 3600 * 4, timeSpentSeconds: 3600 }).percent, 25);
  assert.equal(L.timeProgress(null).label, 'нет оценки');
});

test('parseDuration', () => {
  assert.equal(L.parseDuration('1h 30m'), 5400);
  assert.equal(L.parseDuration('2ч 15м'), 8100);
  assert.equal(L.parseDuration('1d'), 8 * 3600);
  assert.equal(L.parseDuration('1.5'), 5400);
  assert.equal(L.parseDuration('abc'), 0);
});

test('parseStreamLine', () => {
  assert.equal(L.parseStreamLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }))[0].sessionId, 's1');
  const a = L.parseStreamLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Bash', input: { command: 'dotnet test' } }] } }));
  assert.deepEqual(a.map((x) => x.kind), ['text', 'tool']);
  assert.equal(a[1].text, '$ dotnet test');
  const r = L.parseStreamLine(JSON.stringify({ type: 'result', subtype: 'success', result: 'done', total_cost_usd: 0.5, session_id: 's1' }))[0];
  assert.equal(r.isError, false);
  assert.equal(r.costUsd, 0.5);
  assert.deepEqual(L.parseStreamLine(''), []);
  assert.equal(L.parseStreamLine('not json')[0].kind, 'raw');
});

test('branchName, lineForTarget, projectForIssue', () => {
  assert.equal(L.branchName('{key}-{line}', 'NHQ-6774', 'hq'), 'NHQ-6774-hq');
  const repo = { bases: { hq: 'hq', dev: 'main' } };
  assert.equal(L.lineForTarget(repo, 'main'), 'dev');
  assert.equal(L.lineForTarget(repo, 'release'), 'release');
  assert.equal(L.projectForIssue([{ jiraProject: 'NHQ' }], 'nhq-1').jiraProject, 'NHQ');
});

test('normalizeRepoUrl и submoduleProjects', () => {
  assert.equal(L.normalizeRepoUrl('https://git.netevia.dev/hq/hq.git'), 'hq/hq');
  assert.equal(L.normalizeRepoUrl('git@git.netevia.dev:hq/clients/RMQClient.git'), 'hq/clients/rmqclient');
  assert.equal(L.normalizeRepoUrl('ssh://git@git.netevia.dev:2222/hq/hq.tests'), 'hq/hq.tests');
  assert.equal(L.normalizeRepoUrl('hq/clients/hqpd.client'), 'hq/clients/hqpd.client');
  const gm = '[submodule "a"]\n\tpath = master/hq.tests\n\turl = https://git.netevia.dev/hq/hq.tests.git\n[submodule "b"]\n\turl = ../clients/fd.fiserv.client\n';
  assert.deepEqual(L.submoduleProjects(gm, 'hq/hq'), ['hq/hq.tests', 'hq/clients/fd.fiserv.client']);
});

test('dailyWindow: 7:00 по Майами, выходные и переход на летнее время', () => {
  const tz = 'America/New_York';
  // вт 15.12.2026 08:00 Майами (зимнее, UTC-5) = 13:00Z
  let w = L.dailyWindow(Date.parse('2026-12-15T13:00:00Z'), { tz });
  assert.equal(w.date, '2026-12-15');
  assert.equal(new Date(w.due).toISOString(), '2026-12-15T12:00:00.000Z');
  assert.equal(new Date(w.from).toISOString(), '2026-12-14T12:00:00.000Z');
  // пн 14.12.2026 → с пятницы 11.12
  w = L.dailyWindow(Date.parse('2026-12-14T13:00:00Z'), { tz });
  assert.equal(w.fromDate, '2026-12-11');
  assert.equal(new Date(w.from).toISOString(), '2026-12-11T12:00:00.000Z');
  // сб — не рабочий день
  assert.equal(L.dailyWindow(Date.parse('2026-12-19T13:00:00Z'), { tz }).isWorkday, false);
  // пн 9.03.2026 — после перехода на летнее (8.03): 7:00 = 11:00Z, а пятница 6.03 7:00 = 12:00Z
  w = L.dailyWindow(Date.parse('2026-03-09T14:00:00Z'), { tz });
  assert.equal(new Date(w.due).toISOString(), '2026-03-09T11:00:00.000Z');
  assert.equal(new Date(w.from).toISOString(), '2026-03-06T12:00:00.000Z');
  // поздно вечером по UTC — в Майами ещё прошлый день
  assert.equal(L.dailyWindow(Date.parse('2026-12-16T03:00:00Z'), { tz }).date, '2026-12-15');
});

test('dailyWindow: 7:00 AM EST — зимой совпадает с Майами, «EST круглый год» летом остаётся 12:00Z', () => {
  // декабрь: восточное время = EST, 7:00 = 12:00Z
  assert.equal(new Date(L.dailyWindow(Date.parse('2026-12-15T13:00:00Z'), { tz: 'America/New_York' }).due).toISOString(), '2026-12-15T12:00:00.000Z');
  // июль: Майами на EDT → 11:00Z, фиксированный EST → 12:00Z
  assert.equal(new Date(L.dailyWindow(Date.parse('2026-07-14T14:00:00Z'), { tz: 'America/New_York' }).due).toISOString(), '2026-07-14T11:00:00.000Z');
  assert.equal(new Date(L.dailyWindow(Date.parse('2026-07-14T14:00:00Z'), { tz: 'Etc/GMT+5' }).due).toISOString(), '2026-07-14T12:00:00.000Z');
  const name = (ts) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'short' }).formatToParts(new Date(ts)).find((x) => x.type === 'timeZoneName').value;
  assert.equal(name(Date.parse('2026-12-15T12:00:00Z')), 'EST');
  assert.equal(name(Date.parse('2026-07-14T11:00:00Z')), 'EDT');
});

test('myOpenThreads: только мои нерешённые треды', () => {
  const d = [
    thread(note('anna', 'mr-review [major] null check', { resolvable: true, resolved: false }), note('maxim', 'fixed in abc', { resolvable: true, resolved: false })),
    thread(note('anna', 'mr-review [minor] typo', { resolvable: true, resolved: true })),
    thread(note('oleg', 'not mine', { resolvable: true, resolved: false })),
    thread(note('anna', 'mr-review Summary (head x)', { resolvable: false })),
  ];
  const t = L.myOpenThreads(d, 'anna');
  assert.equal(t.length, 1);
  assert.equal(t[0].severity, 'major');
  assert.equal(t[0].authorReplied, true);
  assert.equal(t[0].lastBody, 'fixed in abc');
});

test('severityCounts: числа critical/major в отчёте и Summary', () => {
  assert.deepEqual(L.severityCounts('mr-review Summary (head x): 0 critical / 1 major / 4 minor / 2 trivial'), { critical: 0, major: 1 });
  assert.deepEqual(L.severityCounts('Опубликовано: **critical**: 2, major — 3'), { critical: 2, major: 3 });
  assert.deepEqual(L.severityCounts('Опубликовано замечание [major] про null и [major] про гонку'), { critical: 0, major: 2 });
  assert.deepEqual(L.severityCounts('1 критичное, 2 мажорных'), { critical: 1, major: 2 });
  assert.deepEqual(L.severityCounts('0 critical / 0 major / 3 minor. Вердикт: можно мержить'), { critical: 0, major: 0 });
  assert.deepEqual(L.severityCounts(''), { critical: 0, major: 0 });
});

test('approvalBlockers: мажорный баг без открытого треда — апрув не предлагаем', () => {
  const clean = [thread(note('anna', 'mr-review Summary (head x): 0 critical / 0 major / 1 minor', { resolvable: false }))];
  assert.deepEqual(L.approvalBlockers({ discussions: clean, me: 'anna', report: 'Опубликовано 1 minor. Вердикт: approve' }).reasons, []);
  // замечание ушло нерезолвабельной заметкой — открытых тредов нет, но Summary говорит про major
  const nonResolvable = [
    thread(note('anna', 'mr-review [major] NRE on empty list', { resolvable: false })),
    thread(note('anna', 'mr-review Summary (head x): 0 critical / 1 major', { resolvable: false })),
  ];
  const b = L.approvalBlockers({ discussions: nonResolvable, me: 'anna' });
  assert.equal(b.open.length, 0);
  assert.deepEqual(b.reasons, ['в Summary ревью: 1 major']);
  // Summary нет (не опубликовался), про major говорит только отчёт агента
  assert.deepEqual(L.approvalBlockers({ discussions: [], me: 'anna', report: 'Найдено: 1 critical, 0 major' }).reasons, ['в отчёте ревью: 1 critical']);
  // вердикт «нужны изменения»
  assert.deepEqual(L.approvalBlockers({ discussions: [], me: 'anna', report: 'Verdict: Request changes' }).reasons, ['вердикт ревью — нужны изменения']);
  // открытый major коллеги
  const other = [thread(note('oleg', 'mr-review [major] race', { resolvable: true, resolved: false }))];
  assert.deepEqual(L.approvalBlockers({ discussions: other, me: 'anna' }).reasons, ['нерешённых critical/major от других ревьюеров: 1']);
  // мой открытый тред
  const mine = [thread(note('anna', 'mr-review [minor] typo', { resolvable: true, resolved: false }))];
  assert.deepEqual(L.approvalBlockers({ discussions: mine, me: 'anna' }).reasons, ['моих открытых замечаний: 1']);
  // берём последний Summary: прошлый раунд с major, новый — чистый
  const rounds = [
    thread(note('anna', 'mr-review Summary (head a): 1 major', { resolvable: false, at: '2026-12-10T10:00:00Z' })),
    thread(note('anna', 'mr-review Summary (round 2, head b): 0 critical / 0 major', { resolvable: false, at: '2026-12-11T10:00:00Z' })),
  ];
  assert.deepEqual(L.approvalBlockers({ discussions: rounds, me: 'anna' }).reasons, []);
});

test('parseUsage: ответ /usage', () => {
  const t = 'You are currently using your subscription to power your Claude Code usage\n\nCurrent session: 37% used · resets Dec 14, 3:30pm (Europe/Kyiv)\nCurrent week (all models): 8% used · resets Dec 19, 2pm (Europe/Kyiv)\nCurrent week (Fable): 0% used · resets Dec 19, 2pm (Europe/Kyiv)\n\nWhat\'s contributing to your limits usage?\nLast 24h · 521 requests';
  const u = L.parseUsage(t);
  assert.deepEqual(u.limits.map((x) => [x.key, x.used, x.left]), [['session', 37, 63], ['week', 8, 92], ['week:fable', 0, 100]]);
  assert.equal(u.limits[0].label, 'Сессия (5 ч)');
  assert.equal(u.limits[0].resets, 'Dec 14, 3:30pm (Europe/Kyiv)');
  assert.equal(u.limits[2].label, 'Неделя, Fable');
  assert.match(u.details, /Last 24h/);
  assert.deepEqual(L.parseUsage('нет данных').limits, []);
});

test('parseUsage: формат Claude Code 2.1.347 (время сессии между used и resets)', () => {
  const t = 'You are currently using your subscription to power your Claude Code usage\n\nCurrent session: 67% used · 3h 42m of 5h · resets Dec 15, 8pm (Europe/Kyiv)\nCurrent week (all models): 38% used · day 4 of 7 · resets Dec 19, 2pm (Europe/Kyiv)\nCurrent week (Fable): 0% used · resets Dec 19, 2pm (Europe/Kyiv)\n\nWhat\'s contributing to your usage?\nLast 24h · 2934 requests';
  const u = L.parseUsage(t);
  assert.deepEqual(u.limits.map((x) => [x.key, x.used, x.resets]), [['session', 67, 'Dec 15, 8pm (Europe/Kyiv)'], ['week', 38, 'Dec 19, 2pm (Europe/Kyiv)'], ['week:fable', 0, 'Dec 19, 2pm (Europe/Kyiv)']]);
  assert.match(u.details, /Last 24h/);
});

test('NEUTRAL_NOTE: обращение к разработчику без рода', () => {
  assert.match(L.NEUTRAL_NOTE, /gender-neutral/);
  assert.ok(!/%|\n|"/.test(L.NEUTRAL_NOTE)); // одной строкой через cmd.exe
  assert.equal(L.byGender, undefined);
  assert.equal(L.genderNote, undefined);
});

test('parsePlan: волны, конфликты, пропущенные задачи', () => {
  const t = 'Вот план:\n```json\n{"waves":[{"tasks":["NHQ-1","nhq-2"],"reason":"разные модули"},{"tasks":["NHQ-3","NHQ-1"],"reason":"после NHQ-1"}],'
    + '"tasks":{"NHQ-1":{"summary":"валидация","areas":["Fees"],"size":"M"}},"conflicts":[{"tasks":["NHQ-1","NHQ-3"],"reason":"оба меняют FeesService"}],"notes":"ok"}\n```';
  const p = L.parsePlan(t, ['NHQ-1', 'NHQ-2', 'NHQ-3', 'NHQ-4']);
  assert.deepEqual(p.waves.map((w) => w.tasks), [['NHQ-1', 'NHQ-2'], ['NHQ-3'], ['NHQ-4']]); // дубль NHQ-1 убран, NHQ-4 добавлен
  assert.equal(p.conflicts[0].reason, 'оба меняют FeesService');
  assert.deepEqual(p.tasks['NHQ-1'].areas, ['Fees']);
  assert.throws(() => L.parsePlan('без json', ['NHQ-1']), /JSON/);
});

test('parsePlan: уровень, модель и вопросы по задаче', () => {
  const p = L.parsePlan('{"waves":[{"tasks":["NHQ-1","NHQ-2"]}],"tasks":{"NHQ-1":{"level":"l3","model":"Opus","questions":["Какой вариант выбрал бизнес?",""]},"NHQ-2":{"model":"gpt"}}}', ['NHQ-1', 'NHQ-2']);
  assert.equal(p.tasks['NHQ-1'].level, 'L3');
  assert.equal(p.tasks['NHQ-1'].model, 'opus');
  assert.deepEqual(p.tasks['NHQ-1'].questions, ['Какой вариант выбрал бизнес?']);
  assert.equal(p.tasks['NHQ-2'].model, ''); // неизвестная модель отброшена
});

test('parseFindings: новые замечания на решение человеку', () => {
  const t = 'Перепроверила 3 прежних треда.\n```json\n{"findings":[{"severity":"Major","file":"A.cs","line":"12","title":"null check","body":"mr-review [major] …"},{"severity":"minor","title":""}]}\n```';
  const f = L.parseFindings(t);
  assert.equal(f.length, 1);
  assert.deepEqual([f[0].severity, f[0].file, f[0].line], ['major', 'A.cs', 12]);
  assert.deepEqual(L.parseFindings('```json\n{"findings":[]}\n```'), []);
  assert.equal(L.parseFindings('обычный отчёт без блока'), null);
});

test('pickInProgress: переходы NHQ-6774 из Jira', () => {
  const list = [
    { id: '4', name: 'Ход запуска', to: 'В работе', toCategory: 'indeterminate' },
    { id: '2', name: 'Закрыть задачу', to: 'Закрыто', toCategory: 'done' },
    { id: '16', name: 'Ready to merge', to: 'Ready to merge', toCategory: 'new' },
    { id: '751', name: 'Merge to Dev', to: 'Ready for Testing Dev', toCategory: 'new' },
  ];
  assert.equal(L.pickInProgress(list).id, '4');
  assert.equal(L.pickInProgress([{ id: '9', to: 'Code Review Level 1', toCategory: 'indeterminate' }]), null);
});

test('parseQuestions', () => {
  const t = 'Исправлено 3 замечания.\n\nQUESTION: Оставить ли старый формат даты в экспорте?\n- QUESTION: Нужен ли индекс на Fees.MID?\n**QUESTION:** третий';
  assert.deepEqual(L.parseQuestions(t), ['Оставить ли старый формат даты в экспорте?', 'Нужен ли индекс на Fees.MID?', 'третий']);
  assert.deepEqual(L.parseQuestions('никаких вопросов'), []);
});

test('parseComponents: последняя строка COMPONENTS, только известные имена', () => {
  const av = ['Netevia HQ', 'HQ API', 'HQ Scheduler', 'No deploy'];
  assert.equal(L.parseComponents('нет строки', av), null);
  assert.deepEqual(L.parseComponents('COMPONENTS: старое\nОтчёт\n**COMPONENTS:** `netevia hq`; HQ API, Неизвестный; HQ API', av), ['Netevia HQ', 'HQ API']);
  assert.deepEqual(L.parseComponents('- COMPONENTS: «No deploy»', av), ['No deploy']);
  assert.deepEqual(L.parseComponents('COMPONENTS:', av), []);
});

test('planComponents: только добавляем, No deploy не вместе с другими', () => {
  assert.deepEqual(L.planComponents([], ['HQ API']), { add: ['HQ API'], remove: [] });
  assert.deepEqual(L.planComponents(['HQ API'], ['HQ API', 'Netevia HQ']), { add: ['Netevia HQ'], remove: [] });
  assert.deepEqual(L.planComponents(['HQ Scheduler'], ['HQ API']), { add: ['HQ API'], remove: [] });
  assert.deepEqual(L.planComponents(['No deploy'], ['HQ API']), { add: ['HQ API'], remove: ['No deploy'] });
  assert.deepEqual(L.planComponents([], ['No deploy']), { add: ['No deploy'], remove: [] });
  assert.deepEqual(L.planComponents(['HQ API'], ['No deploy']), { add: [], remove: [] });
  assert.deepEqual(L.planComponents(['HQ API'], ['HQ API', 'No deploy']), { add: [], remove: [] });
  assert.deepEqual(L.planComponents([], []), { add: [], remove: [] });
});

test('componentsSection и componentsPickPrompt', () => {
  const list = [{ name: 'Netevia HQ', description: 'Netevia HQ (Production)' }, { name: 'No deploy' }];
  const s = P.componentsSection(list);
  assert.match(s, /COMPONENTS: /);
  assert.match(s, /- Netevia HQ — Netevia HQ \(Production\)/);
  assert.equal(P.componentsSection([]), '');
  const p = P.componentsPickPrompt({ key: 'NHQ-1', summary: 'Тест', files: ['hq/master/MiddleWare/a.cs'], components: list });
  assert.match(p, /NHQ-1/);
  assert.match(p, /MiddleWare\/a\.cs/);
  assert.match(p, /COMPONENTS: /);
});

test('quoteCmdArg', () => {
  assert.equal(L.quoteCmdArg('stream-json'), 'stream-json');
  assert.equal(L.quoteCmdArg('Bash(git:*),Bash(npm:*)'), '"Bash(git:*),Bash(npm:*)"');
  assert.equal(L.quoteCmdArg('a "b"'), '"a ""b"""');
});

test('промпты содержат ключевые инструкции', () => {
  const issue = { key: 'NHQ-1', fields: { summary: 'Fix it', description: 'desc', status: { name: 'Открыть' } } };
  const repos = [{ name: 'hq', gitlab: 'hq/hq', branch: 'NHQ-1-hq', base: 'hq' }, { name: 'hq.tests', gitlab: 'hq/hq.tests', branch: 'NHQ-1-hq', base: 'hq', testCommand: 'dotnet test' }];
  const t = P.taskPrompt({ issue, line: 'hq', repos, dev: {}, skill: '# threadwork-develop\nStep 8 — push and merge request', answers: '- Вопрос: вариант?\n  Ответ: warning', model: 'opus' });
  assert.match(t, /NHQ-1: Fix it/);
  assert.match(t, /`hq\.tests\/`.*dotnet test/);
  assert.match(t, /skill `threadwork-develop`/);
  assert.match(t, /Step 8 — push and merge request/);
  assert.match(t, /Ответы разработчика[\s\S]*Ответ: warning/);
  assert.match(t, /выбрана анализом задач: opus/);
  // без файла skill — краткая инструкция с MR и правилом вопросов
  assert.match(P.taskPrompt({ issue, line: 'hq', repos, dev: {} }), /glab mr create[\s\S]*QUESTION: /);
  const c = P.conflictPrompt({ key: 'NHQ-1', mr: { ref: 'hq!1', source_branch: 'NHQ-1-hq', target_branch: 'dev' }, repo: { name: 'hq' } });
  assert.match(c, /git merge origin\/dev/);
  // хук GitLab: коммит должен начинаться с ключа задачи — «Merge origin/hq into …» отклонялся при push
  assert.equal(P.mergeCommitMsg('NHQ-1', { target_branch: 'dev', source_branch: 'NHQ-1-hq' }), "NHQ-1 Merge branch 'dev' into NHQ-1-hq");
  assert.ok(c.includes("`NHQ-1 Merge branch 'dev' into NHQ-1-hq`"));
  // тот же шаблон, что у pre-receive хука hq/hq
  assert.match(P.mergeCommitMsg('NHQ-6940', { target_branch: 'hq', source_branch: 'NHQ-6940-hq' }), /(^(NHQ|SAM|PG|NB)-\d+.+|^Merge.+(branch|tag).+into.+|^Revert.+)/m);
  assert.ok(P.reviewFixPrompt({ key: 'NHQ-1', host: 'git.x', me: 'me', items: [{ mr: { ref: 'hq!1', target_branch: 'dev', source_branch: 'NHQ-1-hq' }, repo: { name: 'hq' }, threads: [], conflict: true }] }).includes("NHQ-1 Merge branch 'dev' into NHQ-1-hq"));
  const th = P.threadsPrompt({ key: 'NHQ-1', mr: { ref: 'hq!1', source_branch: 'b' }, repo: { name: 'hq' }, threads: [{ authorName: 'Duo', body: 'use async', file: 'a.cs', line: 3 }] });
  assert.match(th, /a\.cs:3/);
  assert.match(th, /> use async/);
});

test('isTestCommand: команды с тестами', () => {
  for (const c of ['dotnet test', 'cd hq && dotnet test --no-build', 'npm test', 'npm.cmd run test', 'npx vitest run', 'pytest -q', 'node --test test/']) assert.equal(L.isTestCommand(c), true, c);
  for (const c of ['dotnet build', 'git status', 'npm install', 'cat latest.txt', 'grep -r test src']) assert.equal(L.isTestCommand(c), false, c);
});

const tool = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const res = (id) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } });

test('createActivityClock: research до первой правки, тесты отдельно', () => {
  const c = L.createActivityClock('development', { researchFirst: true, splitTesting: true }, 0);
  c.onEvent(tool('a', 'Read', { file_path: 'x' }), 1000);
  c.onEvent(tool('b', 'Edit', { file_path: 'x' }), 10 * 60000); // 10 мин разведки
  c.onEvent(tool('t', 'Bash', { command: 'dotnet test' }), 20 * 60000);
  c.onEvent(res('t'), 25 * 60000); // 5 мин тестов
  const acc = c.finish(30 * 60000);
  assert.deepEqual(acc, { research: 10 * 60000, development: 15 * 60000, testing: 5 * 60000 });
});

test('createActivityClock: ревью целиком в Code review', () => {
  const c = L.createActivityClock('review', {}, 0);
  c.onEvent(tool('t', 'Bash', { command: 'dotnet test' }), 1000);
  c.onEvent(res('t'), 2000);
  assert.deepEqual(c.finish(60000), { review: 60000 });
});

test('createActivityClock: незавершённый тест считается до конца запуска', () => {
  const c = L.createActivityClock('development', { splitTesting: true }, 0);
  c.onEvent(tool('t', 'Bash', { command: 'npm test' }), 40000);
  assert.deepEqual(c.finish(60000), { development: 40000, testing: 20000 });
});

test('matchClaudeAttribute: значения Claude AI в атрибуте Tempo', () => {
  const attrs = [
    { key: '_Other_', type: 'INPUT_FIELD' },
    { key: '_Activity_', name: 'Activity', type: 'STATIC_LIST', values: ['ClaudeAIResearch', 'ClaudeAICodereview', 'ClaudeAIDevelopment', 'Research', 'Testing'],
      names: { ClaudeAIResearch: 'Claude AI Research', ClaudeAICodereview: 'Claude AI Code review', ClaudeAIDevelopment: 'Claude AI Development', Research: 'Research', Testing: 'Testing' } },
  ];
  const m = L.matchClaudeAttribute(attrs);
  assert.equal(m.key, '_Activity_');
  assert.deepEqual(m.values, { research: 'ClaudeAIResearch', review: 'ClaudeAICodereview', development: 'ClaudeAIDevelopment' });
  assert.deepEqual(m.missing, ['Claude AI Testing']); // «Testing» без Claude AI не подходит
  assert.equal(L.matchClaudeAttribute([{ key: 'x', type: 'STATIC_LIST', values: ['Research'] }]), null);
});

test('findMergeableWorklog / mergedWorklogBody: дописать время в свою запись за дату с тем же видом работы', () => {
  const dev = { values: [{ key: '_Activity_', value: 'ClaudeAIDevelopment' }] };
  const w = (id, o = {}) => ({ tempoWorklogId: id, issue: { id: 101 }, author: { accountId: 'me' }, startDate: '2026-12-16', startTime: '10:00:00',
    timeSpentSeconds: 1800, billableSeconds: 1800, description: 'ревью', attributes: dev, ...o });
  const q = { issueId: '101', accountId: 'me', date: '2026-12-16', attrKey: '_Activity_', value: 'ClaudeAIDevelopment' };
  const list = [
    w(1, { attributes: { values: [{ key: '_Activity_', value: 'ClaudeAITesting' }] } }), // другой вид работы
    w(2, { startDate: '2026-12-15' }), // другая дата
    w(3, { author: { accountId: 'other' } }), // чужая запись
    w(4, { attributes: { values: [] } }), // без вида работы
    w(5),
  ];
  assert.equal(L.findMergeableWorklog(list, q).tempoWorklogId, 5);
  assert.equal(L.findMergeableWorklog(list.slice(0, 4), q), null);
  const b = L.mergedWorklogBody(w(5, { attributes: { values: [...dev.values, { key: '_Other_', value: 'x' }] } }), { seconds: 600, description: 'тесты' });
  assert.deepEqual(b, { issueId: 101, authorAccountId: 'me', timeSpentSeconds: 2400, startDate: '2026-12-16', startTime: '10:00:00',
    description: 'ревью\nтесты', attributes: [{ key: '_Activity_', value: 'ClaudeAIDevelopment' }, { key: '_Other_', value: 'x' }] });
  assert.equal(L.mergedWorklogBody(w(5), { seconds: 60, description: 'ревью' }).description, 'ревью'); // тот же комментарий не дублируется
  assert.equal(L.mergedWorklogBody(w(5, { billableSeconds: 0 }), { seconds: 60 }).billableSeconds, 60);
});

test('updateContext: заполнение контекста по usage основного агента и окну из result', () => {
  let c = L.updateContext(null, { type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
  assert.equal(c.window, 200000);
  c = L.updateContext(c, { type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 80000, cache_creation_input_tokens: 9990, output_tokens: 10000 } } });
  assert.equal(c.tokens, 100000);
  assert.equal(c.pct, 50);
  // ответы субагента не считаются
  c = L.updateContext(c, { type: 'assistant', parent_tool_use_id: 't1', message: { usage: { input_tokens: 190000 } } });
  assert.equal(c.tokens, 100000);
  c = L.updateContext(c, { type: 'result', modelUsage: { 'claude-opus-5-5': { contextWindow: 1000000 } } });
  assert.equal(c.window, 1000000);
  assert.equal(c.pct, 10);
  assert.equal(L.updateContext(null, { type: 'system', subtype: 'init', model: 'opus[1m]' }).window, 1000000);
});

test('sessionMeta / sessionIssueKey / sessionToLog: файл сессии Claude Code', () => {
  const text = [
    JSON.stringify({ type: 'queue-operation' }),
    JSON.stringify({ type: 'user', isSidechain: false, sessionId: 's1', cwd: 'D:\\source\\repos\\SalesCentral\\master\\.claude\\worktrees\\nhq-7001-hq', gitBranch: 'claude/nhq-7001-hq', timestamp: '2026-12-09T17:16:22Z', message: { content: '<system-reminder>служебное</system-reminder>' } }),
    JSON.stringify({ type: 'user', sessionId: 's1', cwd: 'x', timestamp: '2026-12-09T17:16:23Z', message: { content: [{ type: 'text', text: 'Сделай OFAC скан' }] } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T17:16:30Z', message: { content: [{ type: 'text', text: 'Смотрю код' }, { type: 'tool_use', name: 'Bash', input: { command: 'git status' } }] } }),
    JSON.stringify({ type: 'user', timestamp: '2026-12-09T17:16:31Z', message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'субагент' }] } }),
    JSON.stringify({ type: 'custom-title', customTitle: 'NHQ-7001 OFAC' }),
  ].join('\n');
  const m = L.sessionMeta(text);
  assert.equal(m.sessionId, 's1');
  assert.equal(m.cwd, 'D:\\source\\repos\\SalesCentral\\master\\.claude\\worktrees\\nhq-7001-hq');
  assert.equal(m.title, 'NHQ-7001 OFAC');
  assert.equal(m.firstPrompt, 'Сделай OFAC скан');
  assert.equal(m.userTurns, 1);
  assert.equal(L.sessionIssueKey({ title: '', gitBranch: 'claude/nhq-7001-hq' }, ['NHQ']), 'NHQ-7001');
  assert.equal(L.sessionIssueKey({ title: 'нет ключа' }, ['NHQ']), '');
  const log = L.sessionToLog(text);
  assert.deepEqual(log.map((e) => e.kind), ['user', 'text', 'tool']);
  assert.equal(log[2].text, '$ git status');
  assert.ok(L.isUnder('d:/Source/Repos/SalesCentral/master', ['D:\\source\\repos\\SalesCentral']));
  assert.ok(!L.isUnder('D:\\source\\repos\\SalesCentralX', ['D:\\source\\repos\\SalesCentral']));
});

test('sessionStats: контекст, стоимость и время из файла сессии; окно 1M при контексте больше 200k', () => {
  const text = [
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 2, cache_read_input_tokens: 500000, output_tokens: 1000 } } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { usage: { input_tokens: 900000 } } }),
    JSON.stringify({ type: 'cost-state', totalCostUSD: 12.5, totalAPIDuration: 60000, totalToolDuration: 30000 }),
  ].join('\n');
  const st = L.sessionStats(text);
  assert.equal(st.context.tokens, 501002);
  assert.equal(st.context.window, 1000000);
  assert.equal(st.context.model, 'claude-opus-5-5');
  assert.equal(st.costUsd, 12.5);
  assert.equal(st.agentMs, 90000);
  assert.equal(L.sessionStats('').context, null);
});

test('updateAgents: обычный и фоновый агент, действия внутри агента', () => {
  let a = L.updateAgents(null, { type: 'assistant', message: { content: [
    { type: 'tool_use', id: 't1', name: 'Agent', input: { description: 'Review hq!971', subagent_type: 'general-purpose', run_in_background: true } },
    { type: 'tool_use', id: 't2', name: 'Task', input: { description: 'Find usages', subagent_type: 'Explore' } },
  ] } }, 1000);
  assert.equal(Object.keys(a.running).length, 2);
  a = L.updateAgents(a, { type: 'assistant', parent_tool_use_id: 't2', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'Foo' } }] } });
  assert.match(a.running.t2.last, /Foo/);
  a = L.updateAgents(a, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] } });
  assert.equal(a.running.t1.bg, true);
  a = L.updateAgents(a, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'found 3' }] } });
  assert.deepEqual(Object.keys(a.running), ['t1']);
  assert.equal(a.finished, 1);
  a = L.updateAgents(a, { type: 'user', message: { content: '<task-notification>\n<task-id>x</task-id>\n<tool-use-id>t1</tool-use-id>\n<status>completed</status>\n</task-notification>' } });
  assert.equal(Object.keys(a.running).length, 0);
  assert.equal(a.finished, 2);
});

test('reviewFixPrompt: свои треды саморевью резолвить, чужие — нет', () => {
  const mr = { projectPath: 'hq/hq', iid: 1, ref: 'hq!1', url: 'u', source_branch: 'a', target_branch: 'b' };
  const txt = P.reviewFixPrompt({ key: 'NHQ-1', host: 'git.x', me: 'apavlova', items: [{ mr, repo: { name: 'hq' }, threads: [
    { id: 'd1', authorName: 'Anna', authorUsername: 'apavlova', body: 'mr-review [minor] x' },
    { id: 'd2', authorName: 'Anna', authorUsername: 'apavlova', body: 'mr-review [minor] y', answered: true },
    { id: 'd3', authorName: 'Bob', authorUsername: 'bob', body: 'fix this' },
  ] }] });
  assert.match(txt, /d1` · Anna · МОЁ замечание \(саморевью\) — после исправления резолвь/);
  assert.match(txt, /d2` · Anna · МОЁ замечание \(саморевью\), уже отвечено/);
  assert.doesNotMatch(txt, /d3` · Bob · МОЁ/);
  assert.match(txt, /resolved=true/);
});

test('reviewFixPrompt: ревьюер оставил тред открытым — короткое подтверждение, без правок кода', () => {
  const mr = { projectPath: 'hq/clients/fd.fiserv.client', iid: 36, ref: 'fd.fiserv.client!36', url: 'u', source_branch: 'a', target_branch: 'main' };
  const txt = P.reviewFixPrompt({ key: 'NHQ-6770', host: 'git.x', me: 'apavlova', items: [{ mr, repo: { name: 'fd.fiserv.client' }, threads: [
    { id: 'c9', authorName: 'Oleksandr', authorUsername: 'obuchynskyi', body: 'mr-review [major] posAuthentication', lastAuthorName: 'Oleksandr', lastBody: 'Keeping this open as the tracking anchor' },
  ] }] });
  assert.match(txt, /оставляет тред открытым до внешнего события/);
  assert.match(txt, /всё равно ответь одной короткой строкой/);
  assert.match(txt, /Keeping this open as the tracking anchor/);
});

test('threadsPrompt: Duo — ответить и резолвить; полный путь worktree', () => {
  const mr = { projectPath: 'hq/hq', iid: 2, ref: 'hq!2', url: 'u', source_branch: 'a', target_branch: 'b' };
  const txt = P.threadsPrompt({ key: 'NHQ-2', mr, repo: { name: 'hq', worktree: 'D:\\wt\\nhq-2' }, host: 'git.x', me: 'apavlova', threads: [
    { id: 'd9', authorName: 'GitLabDuo', authorUsername: 'GitLabDuo', body: 'title may not show', bot: true },
  ] });
  assert.match(txt, /d9` · GitLabDuo · замечание GitLab Duo — ответь и резолвь тред/);
  assert.match(txt, /полный путь `D:\/wt\/nhq-2`/);
  assert.match(txt, /git push/);
});

test('wallClockTime: параллельные процессы — время по часам, пропорции видов сохраняются', () => {
  // два ревью по 10 мин, идут одновременно со сдвигом 2 мин → по часам 12 мин
  const m = 60000;
  const w = L.wallClockTime([
    { acc: { review: 10 * m }, start: 0, end: 10 * m },
    { acc: { review: 8 * m, testing: 2 * m }, start: 2 * m, end: 12 * m },
  ]);
  assert.equal(w.wallMs, 12 * m);
  assert.equal(w.acc.review + w.acc.testing, 12 * m);
  assert.equal(Math.round(w.acc.testing / m * 10), 12); // 2/20 от 12 мин = 1.2 мин
  // последовательные процессы не урезаются
  const s = L.wallClockTime([{ acc: { review: 5 * m }, start: 0, end: 5 * m }, { acc: { review: 5 * m }, start: 6 * m, end: 11 * m }]);
  assert.equal(s.acc.review, 10 * m);
  assert.deepEqual(L.wallClockTime([]).acc, {});
});

test('effortFor: env, then per-model, then global setting', () => {
  const { effortFor } = require('../electron/logic.cjs');
  const cc = { effortLevel: 'high', modelSettings: { 'claude-opus-5-5': { effortLevel: 'medium' } } };
  assert.equal(effortFor(cc, 'claude-opus-5[1m]'), 'high');
  assert.equal(effortFor(cc, 'claude-opus-5-5[1m]'), 'medium');
  assert.equal(effortFor(cc, 'claude-opus-5', { CLAUDE_CODE_EFFORT_LEVEL: 'low' }), 'low');
  assert.equal(effortFor({}, 'x'), '');
});

test('lastEffort and sessionStats read effort of the main session', () => {
  const { lastEffort, sessionStats } = require('../electron/logic.cjs');
  const lines = [
    JSON.stringify({ type: 'assistant', effort: 'high', message: { model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: 5 } } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, effort: 'low', message: { usage: { input_tokens: 1 } } }),
  ].join('\n');
  assert.equal(lastEffort(lines), 'high');
  assert.equal(sessionStats(lines).context.effort, 'high');
});

test('modelCatalog: newest of each family first, the rest as other models', () => {
  const { modelCatalog } = require('../electron/logic.cjs');
  const c = modelCatalog({ additionalModelCostsCache: { 'claude-opus-5-5': {}, 'claude-opus-5': {}, 'claude-sonnet-5-5': {}, 'claude-haiku-4-5-20251001': {}, 'claude-haiku-5-5': {}, 'claude-fable-5-2': {}, 'claude-fable-5-1': {} },
    additionalModelOptionsCache: [{ value: 'cc-update-required-1', disabled: true }] }, { model: 'opus[1m]', effortLevel: 'high' });
  assert.deepEqual(c.main.map((m) => m.label), ['Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5']);
  assert.deepEqual(c.other.map((m) => m.label), ['Fable 5.1', 'Opus 5', 'Haiku 4.5']);
  assert.equal(c.defaultModel, 'opus[1m]');
  assert.equal(c.defaultEffort, 'high');
});

test('conflictPrompt is self-contained for a fresh session', () => {
  const { conflictPrompt } = require('../electron/prompt.cjs');
  const p = conflictPrompt({ key: 'NHQ-1', summary: 'Do things', mr: { ref: 'hq!1', iid: 1, source_branch: 'f', target_branch: 'dev' }, repo: { name: 'hq', worktree: 'D:/wt/hq' } });
  assert.match(p, /NHQ-1 — Do things/);
  assert.match(p, /D:\/wt\/hq/);
  assert.match(p, /git merge origin\/dev/);
});

test('conflict prompts: проверка по месту конфликта, без полной сборки и «чини до зелёного»', () => {
  const { conflictPrompt, reviewFixPrompt, CONFLICT_CHECK } = require('../electron/prompt.cjs');
  assert.match(CONFLICT_CHECK, /сабмодуле.*ничего не собирай/);
  assert.match(CONFLICT_CHECK, /только проект\(ы\) с этими файлами/);
  assert.match(CONFLICT_CHECK, /сборку проверит CI/);
  const p = conflictPrompt({ key: 'NHQ-1', mr: { ref: 'hq!1', source_branch: 'f', target_branch: 'dev' }, repo: { name: 'hq' } });
  assert.ok(p.includes(CONFLICT_CHECK));
  assert.doesNotMatch(p, /Чини, пока не станет зелёным/);
  const mr = { ref: 'hq!1', url: 'u', projectPath: 'hq/hq', iid: 1, source_branch: 'f', target_branch: 'hq' };
  const rf = reviewFixPrompt({ key: 'NHQ-1', host: 'h', me: 'anna', items: [{ mr, repo: { name: 'hq' }, threads: [], conflict: true }] });
  assert.ok(rf.includes(CONFLICT_CHECK));
  assert.doesNotMatch(rf, /собери проект и прогони тесты; закоммить merge/);
  const plain = reviewFixPrompt({ key: 'NHQ-1', host: 'h', me: 'anna', items: [{ mr, repo: { name: 'hq' }, threads: [] }] });
  assert.ok(!plain.includes(CONFLICT_CHECK));
});

test('myReview: approval kept by GitLab after new commits stays approved, with a note', () => {
  const L2 = require('../electron/logic.cjs');
  const resolved = [{ notes: [{ author: { username: 'anna' }, body: 'fix', resolvable: true, resolved: true, created_at: '2026-12-09T00:00:00Z' }] }];
  const r = L2.myReview({ discussions: resolved, me: 'anna', approvals: [{ username: 'anna', approvedAt: '2026-12-11T00:00:00Z' }], lastCommitAt: '2026-12-12T00:00:00Z' });
  assert.equal(r.state, 'approved');
  assert.equal(r.commitsAfterApproval, true);
  assert.equal(r.needsAction, false);
});

test('reviewFixPrompt: conflict first, then review threads', () => {
  const { reviewFixPrompt, threadsPrompt } = require('../electron/prompt.cjs');
  const mr = { ref: 'hq!1', url: 'u', projectPath: 'hq/hq', iid: 1, source_branch: 'f', target_branch: 'hq' };
  const p = reviewFixPrompt({ key: 'NHQ-1', host: 'h', me: 'anna', items: [{ mr, repo: { name: 'hq' }, threads: [{ id: 'x', authorName: 'Ivan', body: 'fix it' }], conflict: true }] });
  assert.match(p, /сначала разреши конфликт/);
  assert.match(p, /git merge origin\/hq/);
  assert.ok(p.indexOf('git merge origin/hq') < p.indexOf('2. По каждому замечанию'));
  const plain = reviewFixPrompt({ key: 'NHQ-1', host: 'h', me: 'anna', items: [{ mr, repo: { name: 'hq' }, threads: [{ id: 'x', authorName: 'Ivan', body: 'fix it' }] }] });
  assert.doesNotMatch(plain, /git merge origin/);
  assert.match(threadsPrompt({ key: 'NHQ-1', mr, repo: { name: 'hq' }, threads: [], host: 'h', me: 'anna', conflict: true }), /git merge origin\/hq/);
});

test('reviewFixPrompt: conflict in a submodule MR asks to move the parent pointer', () => {
  const { reviewFixPrompt } = require('../electron/prompt.cjs');
  const mr = { ref: 'fd.fiserv.client!36', url: 'u', projectPath: 'hq/clients/fd.fiserv.client', iid: 36, source_branch: 'NHQ-6770', target_branch: 'main' };
  const p = reviewFixPrompt({ key: 'NHQ-6770', host: 'h', me: 'anna', items: [{ mr, repo: { name: 'fd.fiserv.client', submoduleOf: 'hq' }, threads: [], conflict: true }] });
  assert.match(p, /git merge origin\/main/);
  assert.match(p, /сабмодуль `hq`/);
});

test('reviewWorktreePath: папка из настроек, проект и номер MR в имени; пусто — как велит /mr-review', () => {
  assert.equal(L.reviewWorktreePath('D:\\wt\\review\\', { projectPath: 'hq/hq.tests', iid: 42 }), 'D:/wt/review/mr-review-hq_hq.tests-42');
  assert.equal(L.reviewWorktreePath('', { projectPath: 'hq/hq', iid: 1 }), '');
  assert.equal(L.reviewWorktreePath('  ', { projectPath: 'hq/hq', iid: 1 }), '');
  assert.equal(L.reviewWorktreePath('D:/wt', { projectPath: 'hq/hq' }), '');
});

test('reviewWorktreeSection: путь вместо .claude/worktrees; без папки — ничего', () => {
  assert.equal(P.reviewWorktreeSection(''), '');
  const t = P.reviewWorktreeSection('D:/wt/mr-review-hq_hq-7');
  assert.match(t, /git worktree add --detach D:\/wt\/mr-review-hq_hq-7 origin\/<source_branch>/);
  assert.match(t, /INSTEAD of `\.claude\/worktrees\/mr-review-<mrid>`/);
});

test('defaultWorktreesDir: диск D, если домашняя папка на C', () => {
  const { defaultWorktreesDir } = require('../electron/logic.cjs');
  assert.equal(defaultWorktreesDir({ home: 'C:\\Users\\Anna', hasD: true }), 'D:\\threadwork-worktrees');
  assert.equal(defaultWorktreesDir({ home: 'C:\\Users\\Anna', hasD: false }), 'C:\\Users\\Anna\\threadwork-worktrees');
  assert.equal(defaultWorktreesDir({ home: 'E:\\home', hasD: true }), 'E:\\home\\threadwork-worktrees');
  assert.equal(defaultWorktreesDir({ home: '/home/a', hasD: false }), '/home/a/threadwork-worktrees');
});

test('devWorktreePath: в папке задач или внутри клона', () => {
  assert.equal(L.devWorktreePath({ root: 'D:\\wt\\NHQ-1-hq', repoName: 'hq', repoPath: 'D:\\src\\SC', key: 'NHQ-1', line: 'hq' }), 'D:/wt/NHQ-1-hq/hq');
  assert.equal(L.devWorktreePath({ inClone: true, root: 'D:\\wt\\NHQ-1-hq', repoName: 'hq.tests', repoPath: 'D:\\src\\SC\\master\\hq.tests\\', key: 'NHQ-1', line: 'hq' }), 'D:/src/SC/master/hq.tests/.claude/worktrees/NHQ-1-hq');
});

test('промпты дают полный путь worktree, если он известен', () => {
  const issue = { key: 'NHQ-1', fields: { summary: 'Fix it' } };
  const t = P.taskPrompt({ issue, line: 'hq', repos: [{ name: 'hq', gitlab: 'hq/hq', branch: 'b', base: 'hq', worktree: 'D:\\src\\SC\\.claude\\worktrees\\NHQ-1-hq' }], dev: {} });
  assert.match(t, /`hq` — `D:\/src\/SC\/\.claude\/worktrees\/NHQ-1-hq`/);
  const th = P.threadsPrompt({ key: 'NHQ-1', mr: { ref: 'hq!1', source_branch: 'b' }, repo: { name: 'hq', worktree: 'D:/x/hq' }, threads: [] });
  assert.match(th, /worktree `D:\/x\/hq`/);
});

test('safeFileName: без путей, запрещённых символов и зарезервированных имён Windows', () => {
  assert.equal(L.safeFileName('C:\\Users\\x\\shot:1?.png'), 'shot_1_.png');
  assert.equal(L.safeFileName('../../etc/passwd'), 'passwd');
  assert.equal(L.safeFileName('con.txt'), '_con.txt');
  assert.equal(L.safeFileName('  ...  ', 'file'), 'file');
  const long = L.safeFileName('a'.repeat(300) + '.log');
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('.log'));
});

test('withAttachments: пути файлов добавляются к сообщению, без файлов — текст как есть', () => {
  assert.equal(L.withAttachments('  привет ', []), 'привет');
  const m = L.withAttachments('Вот ошибка', ['C:\\a\\1-shot.png', 'C:\\a\\2-log.txt']);
  assert.ok(m.startsWith('Вот ошибка\n'));
  assert.ok(m.includes('- C:\\a\\1-shot.png') && m.includes('- C:\\a\\2-log.txt'));
  assert.ok(L.withAttachments('', ['x']).startsWith('Посмотри приложенные файлы.'));
});

test('поиск по задачам: несколько слов, MR, исполнитель, запуски', async () => {
  const S = await import('../src/search.mjs');
  const issue = { key: 'NHQ-6979', summary: 'TSYS Direct отчёт', status: 'Code Review', assignee: 'Anna P', mrs: [{ ref: 'core!578', title: 'NHQ-6979 TSYS', source_branch: 'nhq-6979-hq' }] };
  const t = S.issueSearchText(issue);
  assert.ok(S.matchesQuery(t, ''));
  assert.ok(S.matchesQuery(t, '6979'));
  assert.ok(S.matchesQuery(t, 'tsys  ОТЧЕТ'));
  assert.ok(S.matchesQuery(t, 'review anna'));
  assert.ok(S.matchesQuery(t, '!578'));
  assert.ok(!S.matchesQuery(t, 'tsys nhq-7000'));
  const run = { key: 'NHQ-7012', summary: 'Фильтр ISO', line: 'hq', repos: [{ name: 'netevia-core', branch: 'NHQ-7012-hq' }], lastText: 'Готово, тесты прошли' };
  const rt = S.runSearchText(run);
  assert.ok(S.matchesQuery(rt, 'core iso'));
  assert.ok(S.matchesQuery(rt, 'тесты'));
  assert.ok(!S.matchesQuery(rt, 'review'));
});

test('resolveWikiDir: своя папка с WIKI.md, автопоиск в папке с проектами, иначе пусто', () => {
  const have = (...paths) => (p) => paths.includes(p);
  assert.equal(L.resolveWikiDir({ configured: 'D:\\wiki\\', reposDir: 'D:\\src', exists: have('D:\\wiki\\WIKI.md') }), 'D:\\wiki');
  // указанная папка без WIKI.md — не подменяем автопоиском
  assert.equal(L.resolveWikiDir({ configured: 'D:\\wiki', reposDir: 'D:\\src', exists: have('D:\\src\\hq-llm-wiki\\WIKI.md') }), '');
  assert.equal(L.resolveWikiDir({ configured: '', reposDir: 'D:\\src', exists: have('D:\\src\\hq-llm-wiki\\WIKI.md') }), 'D:\\src\\hq-llm-wiki');
  assert.equal(L.resolveWikiDir({ configured: '', reposDir: 'D:\\src', exists: () => false }), '');
  assert.equal(L.resolveWikiDir({ configured: '  ', reposDir: '', exists: () => true }), '');
  assert.equal(L.resolveWikiDir({ configured: '/home/u/wiki/', reposDir: '', exists: have('/home/u/wiki/WIKI.md') }), '/home/u/wiki');
});

test('taskPrompt: секция вики — пути, свои файлы, пуш по настройке; без вики секции нет', () => {
  const issue = { key: 'NHQ-77', fields: { summary: 'S', issuetype: { name: 'Bug' } } };
  const repos = [{ name: 'hq', gitlab: 'hq/hq', branch: 'b', base: 'hq' }];
  const wiki = { dir: 'D:\\src\\hq-llm-wiki', email: 'dev@x.com', push: false };
  const t = P.taskPrompt({ issue, line: 'hq', repos, dev: {}, skill: 'SKILL', wiki });
  assert.match(t, /## Вики HQ/);
  assert.match(t, /D:\/src\/hq-llm-wiki\/\.agents/);
  assert.match(t, /wiki\/tasks\/task-nhq-77\.md/);
  assert.match(t, /tasks_dev@x\.com\.md/);
  assert.match(t, /Вики не пушь/);
  assert.match(t, /log_dev@x\.com\.md/, 'запись в личный лог (§8)');
  assert.match(t, /commit -m "NHQ-77 Wiki: /, 'коммит как принято в вики');
  assert.match(t, /grep -l "task-nhq-77" tasks_\*\.md/, 'проверка владельца (§13.2)');
  assert.match(t, /только главная сессия/);
  assert.ok(t.indexOf('## Вики HQ') < t.indexOf('SKILL'), 'секция вики — до текста skill');
  assert.match(P.taskPrompt({ issue, line: 'hq', repos, dev: {}, wiki: { ...wiki, push: true } }), /push origin main/);
  const ro = P.taskPrompt({ issue, line: 'hq', repos, dev: {}, wiki: { ...wiki, email: '' } });
  assert.match(ro, /только читай/);
  assert.doesNotMatch(ro, /След задачи/);
  assert.doesNotMatch(P.taskPrompt({ issue, line: 'hq', repos, dev: {} }), /Вики HQ/);
});

test('minutesUp: время к списанию округляется вверх до минуты', async () => {
  const { minutesUp } = await import('../src/timemath.mjs');
  assert.equal(minutesUp(0), 0);
  assert.equal(minutesUp(undefined), 0);
  assert.equal(minutesUp(1000), 1);
  assert.equal(minutesUp(60000), 1);
  assert.equal(minutesUp(60001), 2);
  assert.equal(minutesUp(14 * 60000 + 20000), 15);
});

test('planDayFill: добивка до нормы в пределах оценки, чужие и без оценки — мимо', async () => {
  const { planDayFill, overEstimateMin } = await import('../src/timemath.mjs');
  const h = 3600;
  const tasks = {
    'NHQ-1': { est: 10 * h, spent: 2 * h, mine: true },
    'NHQ-2': { est: 3 * h, spent: 2 * h, mine: true }, // запас 60 мин
    'NHQ-3': { est: 5 * h, spent: 0, mine: false },
    'NHQ-4': { est: 0, spent: h, mine: true },
  };
  // 8 ч: в Tempo 60 мин (NHQ-3 ревью), Claude 60 + 60 + 30 → не хватает 270
  const p = planDayFill({ normMin: 480, loggedMin: { 'NHQ-3': 60 }, rowsMin: { 'NHQ-1': 60, 'NHQ-2': 60, 'NHQ-4': 30 }, pendingMin: { 'NHQ-1': 60, 'NHQ-2': 30 }, tasks });
  assert.equal(p.need, 270);
  // NHQ-2: запас 60 - 30 несписанных = 30, упирается; остальное — NHQ-1
  assert.deepEqual(p.fill.map((f) => [f.key, f.minutes]), [['NHQ-1', 240], ['NHQ-2', 30]]);
  assert.equal(p.short, 0);
  assert.deepEqual(p.skipped.map((s) => s.reason).sort(), ['нет оценки', 'чужая']);
  // запаса не хватает: остаток виден, без служебной задачи не распределяется
  const q = planDayFill({ normMin: 480, rowsMin: { 'NHQ-2': 60 }, tasks });
  assert.deepEqual(q.fill.map((f) => [f.key, f.minutes]), [['NHQ-2', 60]]);
  assert.equal(q.short, 360);
  const r = planDayFill({ normMin: 480, rowsMin: { 'NHQ-2': 60 }, tasks, serviceKey: 'NHQ-9' });
  assert.deepEqual(r.fill.map((f) => [f.key, f.minutes, !!f.service]), [['NHQ-2', 60, false], ['NHQ-9', 360, true]]);
  assert.equal(r.short, 0);
  // перебор: ничего не добивается
  const o = planDayFill({ normMin: 480, loggedMin: { 'NHQ-1': 500 }, tasks });
  assert.equal(o.over, 20); assert.deepEqual(o.fill, []);
  // округление: сумма ровно до нормы
  const e = planDayFill({ normMin: 480, rowsMin: { 'NHQ-1': 1, 'NHQ-5': 1, 'NHQ-6': 1 }, tasks: { 'NHQ-1': tasks['NHQ-1'], 'NHQ-5': tasks['NHQ-1'], 'NHQ-6': tasks['NHQ-1'] } });
  assert.equal(e.fill.reduce((n, f) => n + f.minutes, 0), 477);
  // за оценкой с учётом несписанного
  assert.equal(overEstimateMin(tasks['NHQ-2'], 90), 30);
  assert.equal(overEstimateMin(tasks['NHQ-2'], 60), 0);
  assert.equal(overEstimateMin(tasks['NHQ-4'], 999), 0);
});

test('pushOrder: сабмодуль пушится раньше родителя, остальной порядок прежний', () => {
  const hq = { name: 'hq', gitlab: 'hq/hq' };
  const tests = { name: 'hq.tests', gitlab: 'hq/hq.tests' };
  const other = { name: 'core', gitlab: 'hq/core' };
  const gm = { hq: '[submodule "hq.tests"]\n\tpath = hq.tests\n\turl = ../hq.tests.git\n' };
  assert.deepEqual(L.pushOrder([hq, other, tests], gm).map((x) => x.name), ['hq.tests', 'hq', 'core']);
  assert.deepEqual(L.pushOrder([tests, hq], gm).map((x) => x.name), ['hq.tests', 'hq']);
  assert.deepEqual(L.pushOrder([hq, other], {}).map((x) => x.name), ['hq', 'core']);
  assert.deepEqual(L.pushOrder(undefined), []);
});

test('mergedMrFor: ветка после squash-merge не пушится заново, новые коммиты — пушатся', () => {
  const merged = [{ iid: 338, sha: 'aaa', web_url: 'u338', commits: ['aaa', 'bbb', 'ccc'] }];
  assert.equal(L.mergedMrFor('aaa', merged).iid, 338); // HEAD = последний коммит смерженного MR
  assert.equal(L.mergedMrFor('bbb\n', merged).iid, 338); // HEAD позади (старый worktree)
  assert.equal(L.mergedMrFor('ddd', merged), null); // после merge появились новые коммиты
  assert.equal(L.mergedMrFor('aaa', []), null);
  assert.equal(L.mergedMrFor('', merged), null);
  assert.equal(L.mergedMrFor('aaa', undefined), null);
});

test('unread: новый ответ Claude после последнего открытия чата', async () => {
  const U = await import('../src/unread.mjs');
  const done = { id: 'A@hq', status: 'done', finishedAt: 2000 };
  assert.equal(U.isUnread(done, {}), true, 'никогда не открывали');
  assert.equal(U.isUnread(done, { 'A@hq': 1500 }), true, 'ответ пришёл после открытия');
  assert.equal(U.isUnread(done, { 'A@hq': 2500 }), false, 'открыли после ответа');
  assert.equal(U.isUnread({ ...done, status: 'running' }, {}), false, 'пока работает — не помечаем');
  assert.equal(U.isUnread({ id: 'B', status: 'idle' }, {}), false, 'ходов ещё не было');
  // первый запуск: всё уже законченное — прочитано, но не откатываем более позднюю отметку
  const seeded = U.seedSeen([done, { id: 'C', finishedAt: 100 }, { id: 'D' }], { C: 300 });
  assert.deepEqual(seeded, { 'A@hq': 2000, C: 300 });
  assert.equal(U.isUnread(done, seeded), false);
  assert.deepEqual(U.pruneSeen([done], { 'A@hq': 1, gone: 2 }), { 'A@hq': 1 });
});

test('extractTaskPlan: последний блок между маркерами', () => {
  assert.equal(L.extractTaskPlan('нет плана'), null);
  assert.equal(L.extractTaskPlan(''), null);
  assert.equal(L.extractTaskPlan(null), null);
  assert.equal(L.extractTaskPlan(`x\n${L.TASK_PLAN_START}\n# План\n- шаг\n${L.TASK_PLAN_END}\nQUESTION: ?`), '# План\n- шаг');
  const two = `${L.TASK_PLAN_START}\nстарый\n${L.TASK_PLAN_END}\n${L.TASK_PLAN_START}\nновый\n${L.TASK_PLAN_END}`;
  assert.equal(L.extractTaskPlan(two), 'новый');
  assert.equal(L.extractTaskPlan(`${L.TASK_PLAN_START}\nбез конца\n`), 'без конца');
  assert.equal(L.extractTaskPlan(`${L.TASK_PLAN_START}\n  \n${L.TASK_PLAN_END}`), null);
});

test('markdownToJiraWiki: разметка Jira', () => {
  const md = [
    '# Заголовок', '## Под', '**жирный** и *курсив* и `код {x}` [ссылка](https://a.b) ~~было~~',
    '- пункт', '  - вложенный', '- [ ] задача', '- [x] готово', '1. раз', '2. два',
    '| A | B |', '|---|---|', '| 1 | **2** |', '', '```sql', 'select *', '```', '> цитата', '---',
  ].join('\n');
  const w = L.markdownToJiraWiki(md).split('\n');
  assert.equal(w[0], 'h1. Заголовок');
  assert.equal(w[1], 'h2. Под');
  assert.equal(w[2], '*жирный* и _курсив_ и {{код \\{x\\}}} [ссылка|https://a.b] -было-');
  assert.deepEqual(w.slice(3, 9), ['* пункт', '** вложенный', '* ☐ задача', '* ☑ готово', '# раз', '# два']);
  assert.ok(w.includes('||A||B||'));
  assert.ok(w.includes('| 1 | *2* |'));
  assert.ok(!w.some((l) => /^\|-/.test(l)), 'строка-разделитель таблицы убрана');
  const code = w.indexOf('{code:sql}');
  assert.ok(code > 0);
  assert.equal(w[code + 1], 'select *', 'внутри кода разметку не трогаем');
  assert.equal(w[code + 2], '{code}');
  assert.ok(w.includes('bq. цитата'));
  assert.ok(w.includes('----'));
});

test('planPrompt: только чтение, маркеры, вопросы', () => {
  const issue = { key: 'NHQ-5380', fields: { summary: 'Описать процесс', description: 'Без кода', status: { name: 'Открыть' } } };
  const p = P.planPrompt({ issue, repos: [{ name: 'hq', path: 'D:\\src\\hq' }], wiki: { dir: 'D:\\wiki' }, extra: 'Пиши кратко' });
  assert.match(p, /NHQ-5380/);
  assert.match(p, /=== PLAN ===[\s\S]*=== END PLAN ===/);
  assert.match(p, /QUESTION: /);
  assert.match(p, /только чтение/i);
  assert.ok(p.includes('D:/src/hq'));
  assert.ok(p.includes('D:/wiki/index.md'));
  assert.match(p, /Пиши кратко/);
  assert.match(p, /ThreadWork/);
  assert.match(p, /## Summary/);
  assert.match(p, /на английском/);
  assert.match(p, /по-русски/);
  assert.match(P.planPrompt({ issue }), /клона репозитория нет/i);
});

test('taskPrompt включает данные задачи через issueLines', () => {
  const issue = { key: 'NHQ-2', fields: { summary: 's', description: 'описание задачи', status: { name: 'Открыть' }, labels: ['l1'] } };
  const lines = P.issueLines(issue).join('\n');
  assert.match(lines, /описание задачи/);
  assert.ok(P.taskPrompt({ issue, line: 'hq', repos: [], dev: {} }).includes(lines));
});

test('chattime: время сообщений, длительность блоков и этапов', async () => {
  const C = await import('../src/chattime.mjs');
  const now = new Date(2026, 11, 16, 18, 0).getTime();
  assert.equal(C.clock(new Date(2026, 11, 16, 9, 5).getTime(), now), '09:05');
  assert.equal(C.clock(new Date(2026, 11, 15, 23, 59).getTime(), now), '15 дек 23:59');
  assert.equal(C.clock(new Date(2025, 0, 2, 7, 0).getTime(), now), '2 янв 2025 07:00');
  assert.equal(C.clock(null, now), '');
  assert.equal(C.durText(12400), '12 с');
  assert.equal(C.durText(185000), '3 мин 05 с');
  assert.equal(C.durText(67 * 60000), '1 ч 07 мин');
  assert.equal(C.durText(51 * 3600000), '2 дн 3 ч');
  assert.equal(C.stopwatch(42000), '0:42');
  assert.equal(C.stopwatch(3725000), '1:02:05');
  const s = 1000;
  const T = now;
  const chat = [
    { type: 'user', t: T },
    { type: 'act', items: [{ t: T + 5 * s }, { t: T + 20 * s }] },
    { type: 'claude', t: T + 30 * s },
    { type: 'act', items: [{ t: T + 40 * s }] },
    { type: 'claude', t: T + 60 * s, tEnd: T + 61 * s },
    { type: 'user', t: T + 361 * s },
    { type: 'act', items: [{ t: T + 370 * s }, { t: T + 400 * s }] },
  ];
  const { chat: out, turnStart } = C.timeChat(chat);
  assert.equal(out[1].ms, 20 * s, 'блок действий — от моего сообщения до последнего действия');
  assert.equal(out[3].ms, 10 * s, 'следующий блок — от ответа Claude');
  assert.equal(out[2].turnMs, undefined, 'промежуточный ответ не подписан');
  assert.equal(out[4].turnMs, 61 * s, 'этап — до итога хода');
  assert.equal(out[5].waitMs, 300 * s, 'мой ответ — через 5 минут после конца хода');
  assert.equal(out[6].turnMs, 39 * s, 'ход без ответа текстом подписан у блока действий');
  assert.equal(turnStart, T + 361 * s);
  const open = C.timeChat(chat, { open: true }).chat;
  assert.equal(open[6].turnMs, undefined, 'идущий ход не подписан — для него живой счётчик');
  assert.equal(open[4].turnMs, 61 * s);
  // запуск без моего сообщения: этап считается с первой записи
  assert.equal(C.timeChat([{ type: 'act', items: [{ t: T + 10 * s }] }, { type: 'claude', t: T + 70 * s }]).chat[1].turnMs, 60 * s);
  assert.equal(chat[1].ms, undefined, 'исходные сообщения не меняются');
});

test('findJiraPlan: последний комментарий с подписью ThreadWork, без подписи', () => {
  const sig = L.TASK_PLAN_SIGNATURE;
  const comments = [
    { id: '1', created: '2026-12-10T10:00:00.000+0200', body: `h2. Summary\nold\n\n----\n${sig}` },
    { id: '2', created: '2026-12-12T10:00:00.000+0200', body: 'обычный комментарий' },
    { id: '3', created: '2026-12-11T10:00:00.000+0200', body: `h2. Summary\nnew\n\n----\n${sig}` },
  ];
  const p = L.findJiraPlan(comments);
  assert.equal(p.id, '3');
  assert.equal(p.text, 'h2. Summary\nnew');
  assert.equal(L.findJiraPlan([{ body: 'нет плана' }]), null);
  assert.equal(L.findJiraPlan([]), null);
});

test('pickTaskPlan: сессия, Jira, запреты', () => {
  const jira = { text: 'jira plan', at: 1000 };
  const run = (planAsk, extra = {}) => ({ status: 'done', planAsk, ...extra });
  assert.deepEqual(L.pickTaskPlan(null, null), { ok: false, reason: 'none' });
  assert.equal(L.pickTaskPlan(null, jira).source, 'jira');
  assert.equal(L.pickTaskPlan(run({ text: 'local', state: 'ask', at: 2000 }), jira).source, 'session');
  assert.equal(L.pickTaskPlan(run({ text: 'local', state: 'declined', at: 500 }), jira).source, 'jira', 'в Jira свежее');
  assert.equal(L.pickTaskPlan(run({ text: 'local', state: 'published', at: 500, publishedAt: 1500 }), jira).source, 'session');
  assert.equal(L.pickTaskPlan(run(null), jira).source, 'jira', 'сессия без плана — берём из Jira');
  assert.equal(L.pickTaskPlan(run({ text: 'x', state: 'draft' }), jira).reason, 'questions');
  assert.equal(L.pickTaskPlan(run(null, { needsAnswer: true }), jira).reason, 'questions');
  assert.equal(L.pickTaskPlan({ status: 'running' }, jira).reason, 'busy');
});

test('taskPrompt: утверждённый план заменяет разведку и план skill', () => {
  const issue = { key: 'NHQ-1', fields: { summary: 'S' } };
  const t = P.taskPrompt({ issue, line: 'hq', repos: [], dev: {}, skill: '# skill', plan: { text: '## Phases\n1. do it', source: 'jira' } });
  assert.match(t, /## Утверждённый план задачи/);
  assert.match(t, /опубликован комментарием в Jira/);
  assert.match(t, /## Phases\n1\. do it/);
  assert.ok(t.indexOf('Утверждённый план') < t.indexOf('# skill'));
  assert.doesNotMatch(P.taskPrompt({ issue, line: 'hq', repos: [], dev: {}, skill: '' }), /Утверждённый план/);
});

test('devBusy: идущая разработка блокирует новый запуск, план и ревью — нет', () => {
  assert.equal(L.devBusy([]), null);
  assert.equal(L.devBusy([{ line: 'plan', status: 'running' }, { line: 'review', status: 'queued' }]), null);
  assert.equal(L.devBusy([{ line: 'hq', status: 'done' }, { line: 'dev', status: 'failed' }]), null);
  assert.match(L.devBusy([{ line: 'hq', status: 'running' }]), /уже идёт \(hq\)/);
  assert.match(L.devBusy([{ line: 'dev', status: 'queued' }]), /уже идёт \(dev\)/);
  assert.match(L.devBusy([{ line: 'hq', status: 'idle', needsAnswer: true }]), /ждёт ответа/);
});

test('permissionArgs: пусто — режим как в Claude Code, иначе --permission-mode', () => {
  assert.deepEqual(L.permissionArgs(''), []);
  assert.deepEqual(L.permissionArgs(undefined), []);
  assert.deepEqual(L.permissionArgs('acceptEdits; rm -rf'), []);
  assert.deepEqual(L.permissionArgs('auto'), ['--permission-mode', 'auto']);
  assert.deepEqual(L.permissionArgs('bypassPermissions'), ['--permission-mode', 'bypassPermissions']);
});

test('splitQueueResults: ошибка по одной задаче не ломает очередь', () => {
  const queue = [{ key: 'NHQ-1' }, { key: 'NHQ-2' }, { key: 'NHQ-3' }];
  const ok = { key: 'NHQ-1', mrs: [] };
  const r = L.splitQueueResults(queue, [ok, { error: 'GitLab 502' }, null]);
  assert.deepEqual(r.items, [ok]);
  assert.deepEqual(r.failed, [{ key: 'NHQ-2', error: 'GitLab 502' }]);
});

test('isAuthError: истёкший или отсутствующий вход Claude Code, а не любая ошибка', () => {
  assert.ok(L.isAuthError('Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.'));
  assert.ok(L.isAuthError('Invalid API key · Please run /login'));
  assert.ok(L.isAuthError('Not logged in'));
  assert.ok(!L.isAuthError('API Error: 400 model does not support this'));
  assert.ok(!L.isAuthError('тест вернул 4010 записей'));
  assert.ok(!L.isAuthError(''));
});
