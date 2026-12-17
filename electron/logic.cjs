// Чистая логика без Electron и сети — покрыта тестами в test/logic.test.cjs.
// Правила статусов ревью совпадают со skill'ом code-review-board.

const KEY_RE = /\b([A-Z][A-Z0-9_]+-\d+)(?!\d)/g;

/** Все ключи Jira в строках (заголовок MR, ветка). Ветки бывают в нижнем регистре. */
function extractKeys(...texts) {
  const keys = new Set();
  for (const t of texts) {
    if (!t) continue;
    for (const m of String(t).toUpperCase().matchAll(KEY_RE)) keys.add(m[1]);
  }
  return [...keys];
}

/** key -> [mr] по заголовку и ветке MR. */
function mapMrsToIssues(mrs) {
  const map = {};
  for (const mr of mrs || []) {
    for (const key of extractKeys(mr.title, mr.source_branch)) {
      map[key] ||= [];
      if (!map[key].some((x) => x.id === mr.id)) map[key].push(mr);
    }
  }
  return map;
}

/** hq/hq!955 -> hq!955 ; hq/clients/encytropci.client!3 -> encytropci.client!3 */
function shortRef(mr) {
  const full = mr.references?.full || `${mr.project_id}!${mr.iid}`;
  const [proj, iid] = full.split('!');
  return `${proj.split('/').pop()}!${iid}`;
}
function projectPath(mr) {
  return (mr.references?.full || '').split('!')[0];
}

/**
 * Время GitLab → ISO в UTC. Коммиты приходят с поясом автора («13:42+04:00»), заметки и апрувы — в UTC («09:54Z»);
 * строками их сравнивать нельзя.
 */
const utc = (s) => {
  if (!s) return s || '';
  const t = Date.parse(s);
  return Number.isNaN(t) ? String(s) : new Date(t).toISOString();
};

const isSummaryNote = (body) => /^mr-review\s*(\[summary\]|summary)/i.test(String(body || '').trim());
/** Замечание команды /mr-review: «mr-review [major] …» */
const isMrReviewFinding = (body) => /^mr-review\s*\[(critical|major|minor|trivial)\]/i.test(String(body || '').trim());
const findingSeverity = (body) => (String(body || '').trim().match(/^mr-review\s*\[(\w+)\]/i) || [])[1]?.toLowerCase() || '';
const userNotes = (d) => (d.notes || []).filter((n) => !n.system);

/**
 * Замечания к МОЕМУ MR (я автор).
 * todo — нерешённые треды людей, где последнее слово не моё (надо ответить или исправить);
 * waiting — нерешённые, где мой ответ последний; general — общие заметки людей без моего ответа;
 * botOpen — открытые треды ботов (Duo).
 */
function authorThreads({ discussions, approvedBy = [], lastCommitAt, me, bots = [] }) {
  const human = [];
  const general = [];
  const botOpen = [];
  const selfFindings = []; // нерешённые замечания саморевью (/mr-review от моего имени), на которые ещё нет ответа
  const selfAnswered = []; // на них уже ответили (последнее слово моё), но тред не решён
  const summaries = []; // «mr-review Summary» от ревьюера-человека: ревью было, даже если замечаний нет
  for (const d of discussions || []) {
    const n = userNotes(d);
    if (!n.length) continue;
    const f = n[0];
    const l = n[n.length - 1];
    const who = f.author?.username;
    if (who === me) {
      // мои ответы и заметки — не замечания; но «mr-review [severity]» от моего имени — это находки саморевью.
      // Замечание и ответ на него пишутся от одного имени, поэтому «отвечено» = в треде есть ответ и последнее слово моё.
      if (isMrReviewFinding(f.body) && f.resolvable && !f.resolved) {
        const t = { ...threadInfo(d, f, l), severity: findingSeverity(f.body) };
        if (n.length > 1 && l.author?.username === me) selfAnswered.push(t);
        else selfFindings.push(t);
      }
      continue;
    }
    if (bots.includes(who)) {
      if (f.resolvable && !f.resolved && l.author?.username !== me) botOpen.push(threadInfo(d, f, l));
      continue;
    }
    if (isSummaryNote(f.body)) {
      summaries.push({ authorName: f.author?.name, at: utc(f.created_at) });
    } else if (f.resolvable) {
      human.push({ ...threadInfo(d, f, l), resolved: !!f.resolved, myReply: l.author?.username === me, at: utc(f.created_at), severity: findingSeverity(f.body) });
    } else {
      const answered = (discussions || []).some((d2) => userNotes(d2).some((x) => x.author?.username === me && utc(x.created_at) > utc(f.created_at)));
      if (!answered) general.push(threadInfo(d, f, l));
    }
  }
  const open = human.filter((h) => !h.resolved);
  const todo = open.filter((h) => !h.myReply);
  const waiting = open.filter((h) => h.myReply);
  const reviewers = [...new Set([...human, ...summaries].map((h) => h.authorName))];
  const lastReviewerNote = [...human, ...summaries].reduce((m, h) => (h.at > m ? h.at : m), '');
  const approved = approvedBy.filter((u) => u !== me);

  let state;
  if (todo.length || general.length) state = 'todo';
  else if (waiting.length) state = 'waiting';
  else if (human.length && approved.length) state = 'approved';
  else if (human.length) state = 'resolved';
  else if (approved.length) state = 'approved';
  else if (summaries.length) state = 'clean'; // ревьюер прогнал /mr-review, замечаний нет, апрува пока нет
  else state = 'not_reviewed';

  return {
    state, reviewers, approvedBy: approved, summaries,
    total: human.length, todo, waiting, general, botOpen, selfFindings, selfAnswered,
    commitAfterLastNote: human.length && lastCommitAt ? utc(lastCommitAt) > lastReviewerNote : null,
  };
}

/**
 * Моё ревью на чужом MR.
 * states (по приоритету действия): not_reviewed, author_replied, new_commits, resolved_not_approved, waiting_author, approved
 */
function myReview({ discussions, approvals = [], lastCommitAt, me }) {
  const mine = [];
  let myGeneral = 0;
  let myLast = '';
  for (const d of discussions || []) {
    const n = userNotes(d);
    if (!n.length) continue;
    for (const x of n) if (x.author?.username === me && utc(x.created_at) > myLast) myLast = utc(x.created_at);
    const f = n[0];
    const l = n[n.length - 1];
    if (f.author?.username !== me) continue;
    if (f.resolvable) mine.push({ ...threadInfo(d, f, l), resolved: !!f.resolved, authorReplied: l.author?.username !== me });
    else myGeneral++;
  }
  const appr = approvals.find((a) => a.username === me);
  if (appr?.approvedAt && utc(appr.approvedAt) > myLast) myLast = utc(appr.approvedAt);
  const open = mine.filter((t) => !t.resolved);
  const replied = open.filter((t) => t.authorReplied);
  const waiting = open.filter((t) => !t.authorReplied);
  const reviewed = !!appr || mine.length > 0 || myGeneral > 0;
  let newCommits = reviewed && lastCommitAt ? utc(lastCommitAt) > myLast : false;
  // мой апрув пережил push — GitLab не стал его сбрасывать (обычно это merge целевой ветки, а не новые изменения автора):
  // заново ревьюить не нужно, статус «мой апрув стоит», а про коммиты после апрува — только пометка
  const commitsAfterApproval = !!appr && newCommits;
  if (appr) newCommits = false;

  const states = [];
  if (!reviewed) states.push('not_reviewed');
  if (replied.length) states.push('author_replied');
  if (newCommits) states.push('new_commits');
  if (reviewed && !appr && !open.length && !newCommits) states.push('resolved_not_approved');
  if (waiting.length && !replied.length && !newCommits) states.push('waiting_author');
  if (appr && !open.length && !newCommits) states.push('approved');
  if (!states.length) states.push('waiting_author');

  return {
    state: states[0], states, approved: !!appr, commitsAfterApproval, myLast, replied, waiting,
    needsAction: ['not_reviewed', 'author_replied', 'new_commits', 'resolved_not_approved'].includes(states[0]),
  };
}

function threadInfo(d, f, l) {
  const pos = f.position || {};
  return {
    id: d.id,
    authorName: f.author?.name,
    authorUsername: f.author?.username,
    body: String(f.body || '').slice(0, 2000),
    lastBody: l && l !== f ? String(l.body || '').slice(0, 600) : '',
    lastAuthorName: l?.author?.name,
    file: pos.new_path || pos.old_path || '',
    line: pos.new_line || pos.old_line || null,
    createdAt: f.created_at,
  };
}

/**
 * Есть ли /mr-review на текущей ревизии MR: заметка «mr-review Summary» (от любого автора) новее последнего коммита.
 * То же условие проверяет merge-gate job mr-review-complete.
 */
function mrReviewStatus(discussions, lastCommitAt) {
  let last = '';
  for (const d of discussions || []) {
    for (const n of d.notes || []) {
      if (!n.system && /^mr-review\s+summary/i.test(String(n.body || '').trim()) && utc(n.created_at) > last) last = utc(n.created_at);
    }
  }
  return { lastSummaryAt: last || null, current: !!last && (!lastCommitAt || last > utc(lastCommitAt)) };
}

/** Что мешает мержу. Пустой массив — блокеров нет. */
function mergeBlockers(mr) {
  const out = [];
  const s = mr.detailed_merge_status;
  if (mr.has_conflicts || s === 'conflict') out.push({ code: 'conflict', text: `конфликт с ${mr.target_branch}` });
  else if (s === 'need_rebase') out.push({ code: 'need_rebase', text: `нужен rebase на ${mr.target_branch}` });
  if (mr.draft || s === 'draft_status') out.push({ code: 'draft', text: 'Draft' });
  if (s === 'requested_changes') out.push({ code: 'requested_changes', text: 'запрошены изменения' });
  if (s === 'blocked_status') out.push({ code: 'blocked', text: 'заблокирован другим MR' });
  if (mr.head_pipeline?.status === 'failed') out.push({ code: 'pipeline', text: 'пайплайн упал' });
  return out;
}

/** Уровень ревью по статусу задачи: 1, 2 или null. */
function reviewLevel(statusName) {
  const s = String(statusName || '').toLowerCase();
  if (/(code review|pending review) level 1/.test(s)) return 1;
  if (/(code review|pending review) level 2/.test(s)) return 2;
  return null;
}

/**
 * Подсказки о расхождении статуса в Jira и состояния MR.
 * issue: { status, statusCategory, assignedToMe }, mrs: [{ state, author, draft, blockers, approvedOk }]
 */
function statusHints({ status, statusCategory, assignedToMe }, mrs, me) {
  const hints = [];
  const open = mrs.filter((m) => m.state === 'opened');
  const mineOpen = open.filter((m) => m.authorUsername === me && !m.draft);
  const s = String(status || '').toLowerCase();
  const level = reviewLevel(status);
  const readyToMerge = /ready to merge/.test(s);

  if (assignedToMe && !level && !readyToMerge && statusCategory !== 'done' && !/testing|released|готово|закрыто/.test(s) && mineOpen.length) {
    hints.push({ code: 'needs_review_status', text: `MR уже на ревью, а статус «${status}»` });
  }
  if (readyToMerge && open.some((m) => m.blockers.some((b) => b.code === 'conflict' || b.code === 'need_rebase'))) {
    hints.push({ code: 'ready_but_conflict', text: 'Ready to merge, но мержить нельзя: конфликт' });
  } else if (readyToMerge && open.some((m) => !m.approvedOk)) {
    hints.push({ code: 'ready_not_approved', text: 'Ready to merge, но не все MR одобрены' });
  }
  if (level && !open.length && mrs.length === 0) {
    hints.push({ code: 'review_without_mr', text: 'В Code Review, но открытых MR нет' });
  }
  if (level && open.length && open.every((m) => m.approvedOk && !m.blockers.length)) {
    hints.push({ code: 'all_approved', text: 'Все MR одобрены — статус не сдвинут' });
  }
  return hints;
}

/** Время: секунды Jira → прогресс. */
function timeProgress(tt, claudeSeconds = 0) {
  const est = tt?.originalEstimateSeconds || 0;
  const spent = tt?.timeSpentSeconds || 0;
  if (!est && !spent) return { percent: 0, over: false, est, spent, label: 'нет оценки', claudeSeconds };
  const percent = est ? Math.round((spent / est) * 100) : 100;
  const over = est > 0 && spent > est;
  const label = `${fmtDuration(spent)} / ${est ? fmtDuration(est) : '?'}${over ? ` · +${fmtDuration(spent - est)}` : ''}`;
  return { percent: Math.min(100, percent), over, est, spent, label, claudeSeconds };
}

function fmtDuration(sec) {
  sec = Math.round(sec || 0);
  if (sec < 60) return sec ? `${sec}с` : '0ч';
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  if (!h) return `${m}м`;
  return m ? `${h}ч ${m}м` : `${h}ч`;
}

/** Строка «1h 30m», «2ч 15м», «45m», «1.5h» → секунды (для ворклога). */
function parseDuration(text) {
  const s = String(text || '').trim().toLowerCase().replace(',', '.');
  if (!s) return 0;
  let total = 0;
  let matched = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(w|н|d|д|h|ч|m|м)/g)) {
    matched = true;
    const v = parseFloat(m[1]);
    const unit = { w: 5 * 8 * 3600, н: 5 * 8 * 3600, d: 8 * 3600, д: 8 * 3600, h: 3600, ч: 3600, m: 60, м: 60 }[m[2]];
    total += v * unit;
  }
  if (!matched && /^\d+(\.\d+)?$/.test(s)) total = parseFloat(s) * 3600; // голое число = часы
  return Math.round(total);
}

/** Разбор строки вывода `claude -p --output-format stream-json`. */
function parseStreamLine(line) {
  let ev;
  try { ev = JSON.parse(line); } catch { return line.trim() ? [{ kind: 'raw', text: line }] : []; }
  const out = [];
  if (ev.type === 'system' && ev.subtype === 'init') {
    out.push({ kind: 'init', sessionId: ev.session_id, text: `Сессия ${ev.session_id}, модель ${ev.model || '?'}` });
  } else if (ev.type === 'assistant') {
    for (const c of ev.message?.content || []) {
      if (c.type === 'text' && c.text?.trim()) out.push({ kind: 'text', text: c.text });
      else if (c.type === 'tool_use') out.push({ kind: 'tool', text: describeTool(c.name, c.input) });
    }
  } else if (ev.type === 'user') {
    for (const c of ev.message?.content || []) {
      if (c.type === 'tool_result' && c.is_error) {
        const t = typeof c.content === 'string' ? c.content : (c.content || []).map((x) => x.text || '').join('\n');
        out.push({ kind: 'error', text: t.slice(0, 600) });
      }
    }
  } else if (ev.type === 'result') {
    out.push({
      kind: 'result', text: ev.result || '', isError: !!ev.is_error || ev.subtype !== 'success',
      costUsd: ev.total_cost_usd, turns: ev.num_turns, sessionId: ev.session_id, durationMs: ev.duration_ms,
    });
  }
  return out;
}

/**
 * Заполнение контекста сессии Claude по событиям stream-json.
 * usage последнего ответа основного агента (не субагентов): input + cache read + cache creation + output.
 * Окно — из result.modelUsage[].contextWindow, иначе 1M для моделей с «[1m]», иначе 200k.
 */
function updateContext(prev, ev) {
  const c = { ...(prev || {}) };
  if (ev && typeof ev === 'object') {
    // усилие (effort) — если Claude Code сообщает его в событии (в файле сессии оно у каждого ответа)
    if (typeof ev.effort === 'string' && ev.effort && !ev.isSidechain && !ev.parent_tool_use_id) c.effort = ev.effort;
    if (ev.type === 'system' && ev.subtype === 'init' && ev.model) {
      c.model = ev.model;
      if (!c.window) c.window = /\[1m\]/i.test(ev.model) ? 1000000 : 200000;
    } else if (ev.type === 'assistant' && !ev.parent_tool_use_id && !ev.isSidechain && ev.message?.usage) {
      const u = ev.message.usage;
      if (!c.model && ev.message.model) c.model = ev.message.model;
      const t = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
      if (t > 0) c.tokens = t;
    } else if (ev.type === 'result' && ev.modelUsage && typeof ev.modelUsage === 'object') {
      const w = Math.max(0, ...Object.values(ev.modelUsage).map((m) => m?.contextWindow || 0));
      if (w > 0) c.window = w;
    }
  }
  if (!c.window) c.window = 200000;
  // окно не сообщили, а контекст больше 200k — значит, модель с окном 1M
  if (c.tokens > c.window) c.window = 1000000;
  c.pct = c.tokens ? Math.min(100, Math.round((c.tokens / c.window) * 100)) : 0;
  return c;
}

/**
 * Время нескольких параллельных процессов Claude одного запуска (параллельное ревью MR одной задачи):
 * в Tempo идёт время по часам — объединение интервалов, а не сумма процессов. Разбивка по видам работы
 * сохраняет пропорции. parts: [{ acc: { вид: мс }, start, end }] → { acc, wallMs }
 */
function wallClockTime(parts) {
  const list = (parts || []).filter((p) => p && p.end > p.start);
  const iv = list.map((p) => [p.start, p.end]).sort((a, b) => a[0] - b[0]);
  let wall = 0; let cs = null; let ce = null;
  for (const [s, e] of iv) {
    if (cs === null || s > ce) { if (cs !== null) wall += ce - cs; cs = s; ce = e; } else ce = Math.max(ce, e);
  }
  if (cs !== null) wall += ce - cs;
  const sum = {};
  let total = 0;
  for (const p of list) for (const [k, ms] of Object.entries(p.acc || {})) { sum[k] = (sum[k] || 0) + ms; total += ms; }
  const f = total > wall && total > 0 ? wall / total : 1;
  const acc = {};
  for (const [k, ms] of Object.entries(sum)) { const v = Math.round(ms * f); if (v > 0) acc[k] = v; }
  return { acc, wallMs: wall };
}

const AGENT_TOOLS = new Set(['Agent', 'Task']);
const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('\n') : '');

/**
 * Агенты (субагенты) сессии по событиям stream-json, как в Claude Code:
 * старт — tool_use Agent/Task основного агента; обычный заканчивается своим tool_result,
 * фоновый («Async agent launched») — уведомлением <task-notification> с его <tool-use-id>.
 * → { running: { [toolUseId]: { desc, type, bg, startedAt, last } }, finished }
 */
function updateAgents(prev, ev, now = Date.now()) {
  const st = { running: { ...(prev?.running || {}) }, finished: prev?.finished || 0 };
  if (!ev || typeof ev !== 'object') return st;
  const content = ev.message?.content;
  if (ev.type === 'assistant' && Array.isArray(content)) {
    for (const c of content) {
      if (c.type !== 'tool_use') continue;
      if (!ev.parent_tool_use_id && AGENT_TOOLS.has(c.name)) {
        st.running[c.id] = { desc: String(c.input?.description || c.input?.subagent_type || 'агент').slice(0, 120), type: c.input?.subagent_type || '', bg: false, startedAt: now, last: '' };
      } else if (ev.parent_tool_use_id && st.running[ev.parent_tool_use_id]) {
        // действие внутри агента — последнее показываем рядом с ним
        st.running[ev.parent_tool_use_id] = { ...st.running[ev.parent_tool_use_id], last: describeTool(c.name, c.input).slice(0, 140) };
      }
    }
  } else if (ev.type === 'user') {
    const parts = Array.isArray(content) ? content : [{ type: 'text', text: content }];
    for (const c of parts) {
      if (c?.type === 'tool_result' && st.running[c.tool_use_id]) {
        if (/Async agent launched/i.test(textOf(c.content))) st.running[c.tool_use_id] = { ...st.running[c.tool_use_id], bg: true };
        else { delete st.running[c.tool_use_id]; st.finished++; }
      }
      const t = c?.type === 'text' ? String(c.text || '') : '';
      if (t.includes('<task-notification>')) {
        const id = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(t)?.[1]?.trim();
        const status = /<status>([^<]+)<\/status>/.exec(t)?.[1]?.trim() || '';
        if (id && st.running[id] && !/running/i.test(status)) { delete st.running[id]; st.finished++; }
      }
    }
  }
  return st;
}

/**
 * Сведения о сессии Claude Code из её файла: заполнение контекста (по последнему ответу основного агента),
 * стоимость и время работы (последняя запись cost-state).
 */
/**
 * Усилие (effort), с которым Claude Code запустит модель, если оно не передано флагом --effort:
 * переменная CLAUDE_CODE_EFFORT_LEVEL → modelSettings[модель].effortLevel → effortLevel из ~/.claude/settings.json.
 */
function effortFor(ccSettings, model, env = {}) {
  if (env.CLAUDE_CODE_EFFORT_LEVEL) return String(env.CLAUDE_CODE_EFFORT_LEVEL);
  const base = String(model || '').replace(/\[[^\]]*\]$/, '');
  return ccSettings?.modelSettings?.[base]?.effortLevel || ccSettings?.effortLevel || '';
}

/** Последнее усилие (effort) основной сессии в тексте файла сессии Claude Code. */
function lastEffort(text) {
  let effort = '';
  for (const line of String(text || '').split('\n')) {
    if (!line.includes('"effort":"') || line.includes('"isSidechain":true')) continue;
    const m = line.match(/"effort":"([a-z]+)"/);
    if (m) effort = m[1];
  }
  return effort;
}

const MODEL_FAMILIES = ['opus', 'fable', 'sonnet', 'haiku'];

/**
 * Список моделей как в меню Claude: из кэша Claude Code (~/.claude.json: additionalModelCostsCache — модели,
 * доступные аккаунту; additionalModelOptionsCache — дополнительные) и modelSettings из ~/.claude/settings.json.
 * main — новейшая модель каждого семейства (Opus, Fable, Sonnet, Haiku), other — остальные, новые сверху.
 */
function modelCatalog(claudeJson, ccSettings) {
  const ids = new Set([
    ...Object.keys(claudeJson?.additionalModelCostsCache || {}),
    ...(claudeJson?.additionalModelOptionsCache || []).filter((o) => o && !o.disabled).map((o) => String(o.value || '').replace(/\[[^\]]*\]$/, '')),
    ...Object.keys(ccSettings?.modelSettings || {}),
  ]);
  const models = [];
  for (const id of ids) {
    const m = String(id).match(/^claude-(opus|fable|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
    if (!m) continue;
    const ver = Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0);
    const label = `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}`;
    if (models.some((x) => x.label === label)) continue;
    models.push({ id, family: m[1], ver, label });
  }
  models.sort((a, b) => b.ver - a.ver || MODEL_FAMILIES.indexOf(a.family) - MODEL_FAMILIES.indexOf(b.family));
  const main = MODEL_FAMILIES.map((f) => models.find((x) => x.family === f)).filter(Boolean);
  const other = models.filter((x) => !main.includes(x));
  return { main, other, defaultModel: ccSettings?.model || '', defaultEffort: ccSettings?.effortLevel || '' };
}

function sessionStats(text) {
  let context = null;
  let costUsd = 0;
  let agentMs = 0;
  for (const line of String(text || '').split('\n')) {
    if (line.includes('"type":"cost-state"')) {
      try {
        const ev = JSON.parse(line);
        costUsd = ev.totalCostUSD || costUsd;
        agentMs = (ev.totalAPIDuration || 0) + (ev.totalToolDuration || 0) || agentMs;
      } catch { /* ignore */ }
    } else if (line.includes('"type":"assistant"') && line.includes('"usage"')) {
      try { context = updateContext(context, JSON.parse(line)); } catch { /* ignore */ }
    }
  }
  const effort = lastEffort(text);
  if (context && effort) context.effort = effort;
  return { context: context?.tokens ? context : null, costUsd, agentMs };
}

/** Текст сообщения Claude Code без служебных вставок (<system-reminder>, команды, вывод команд). */
function cleanPromptText(content) {
  const raw = typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter((c) => c?.type === 'text').map((c) => c.text || '').join('\n') : '';
  return raw.replace(/<(system-reminder|command-[a-z-]+|local-command-[a-z-]+|ide_[a-z_]+|desktop-app-activity)[^>]*>[\s\S]*?<\/\1>/g, '').trim();
}

/**
 * Сводка файла сессии Claude Code (~/.claude/projects/<папка>/<id>.jsonl) по его тексту:
 * id, папка, ветка, название (custom-title / ai-title / summary), первое сообщение человека.
 */
function sessionMeta(text) {
  const m = { sessionId: '', cwd: '', gitBranch: '', title: '', firstPrompt: '', userTurns: 0 };
  const lines = String(text || '').split('\n');
  for (const line of lines) {
    if (!line || line.length > 200000) continue;
    if (line.includes('"custom-title"') || line.includes('"ai-title"') || line.includes('"type":"summary"')) {
      try {
        const ev = JSON.parse(line);
        const t = ev.customTitle || ev.aiTitle || ev.title || (ev.type === 'summary' ? ev.summary : '');
        // своё название (custom-title) важнее автоматического
        if (t && (ev.type === 'custom-title' || !m.customTitle)) { m.title = String(t); if (ev.type === 'custom-title') m.customTitle = true; }
      } catch { /* ignore */ }
      continue;
    }
    if (!line.includes('"type":"user"')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type !== 'user' || ev.isSidechain) continue;
    if (!m.sessionId && ev.sessionId) m.sessionId = ev.sessionId;
    if (!m.cwd && ev.cwd) m.cwd = ev.cwd;
    if (ev.gitBranch) m.gitBranch = ev.gitBranch;
    const t = cleanPromptText(ev.message?.content);
    if (t) { m.userTurns++; if (!m.firstPrompt) m.firstPrompt = t.slice(0, 300); }
  }
  delete m.customTitle;
  return m;
}

/** Ключ задачи Jira (проекты из настроек) в названии, ветке, папке или первом сообщении сессии. */
function sessionIssueKey(meta, jiraProjects) {
  const keys = (jiraProjects || []).filter(Boolean).map((k) => k.replace(/[^A-Za-z0-9]/g, ''));
  if (!keys.length) return '';
  const re = new RegExp(`\\b(${keys.join('|')})-(\\d+)\\b`, 'i');
  for (const s of [meta.title, meta.gitBranch, meta.cwd, meta.firstPrompt]) {
    const x = re.exec(String(s || ''));
    if (x) return `${x[1].toUpperCase()}-${x[2]}`;
  }
  return '';
}

/** Путь внутри одной из папок (без учёта регистра на Windows). */
function isUnder(p, roots) {
  const norm = (s) => String(s || '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
  const x = norm(p);
  return x !== '' && (roots || []).some((r) => { const n = norm(r); return n && (x === n || x.startsWith(n + '/')); });
}

/**
 * Путь worktree репозитория для разработки задачи. inClone — внутри клона (.claude/worktrees/<KEY>-<линия>),
 * иначе подпапка папки задачи (root/<репозиторий>), как раньше.
 */
// Папка задач по умолчанию: на диске D, если он есть и домашняя папка на C (C обычно маленький), иначе в домашней папке.
function defaultWorktreesDir({ home, hasD }) {
  const h = String(home || '');
  if (hasD && /^c:/i.test(h)) return 'D:\\threadwork-worktrees';
  return `${h.replace(/[\\/]+$/, '')}${h.includes('/') && !h.includes('\\') ? '/' : '\\'}threadwork-worktrees`;
}

const joinPath = (base, name) => {
  const b = String(base).replace(/[\\/]+$/, '');
  return `${b}${b.includes('\\') || !b.includes('/') ? '\\' : '/'}${name}`;
};

/**
 * Папка hq-llm-wiki для агентов: указанная в настройках (если в ней есть WIKI.md),
 * иначе <папка с проектами>\hq-llm-wiki, если она там есть. Нет вики — ''.
 */
/**
 * Claude Code не может работать без нового входа: истёк или отозван токен claude.ai, нет входа, неверный ключ.
 * Такой текст приходит в результате запуска или в stderr; лечится только командой `claude auth login`.
 */
function isAuthError(text) {
  return /OAuth (access )?token (has )?(expired|been revoked)|Failed to authenticate|Re-?authenticate to continue|Not logged in|Please run \/login|Invalid API key|API Error: 401\b/i.test(String(text || ''));
}

function resolveWikiDir({ configured, reposDir, exists }) {
  const own = String(configured || '').trim().replace(/[\\/]+$/, '');
  if (own) return exists(joinPath(own, 'WIKI.md')) ? own : '';
  if (!String(reposDir || '').trim()) return '';
  const guess = joinPath(reposDir, 'hq-llm-wiki');
  return exists(joinPath(guess, 'WIKI.md')) ? guess : '';
}

function devWorktreePath({ inClone, root, repoPath, repoName, key, line }) {
  const norm = (s) => String(s || '').replace(/[\\/]+/g, '/').replace(/\/$/, '');
  if (inClone && repoPath) return `${norm(repoPath)}/.claude/worktrees/${String(`${key}-${line}`).replace(/[^\w.-]+/g, '_')}`;
  return `${norm(root)}/${repoName}`;
}

/**
 * Путь worktree ревью MR в папке из настроек (review.worktreesDir); '' — папки нет, worktree там, где велит /mr-review
 * (.claude/worktrees/mr-review-<iid> в клоне). Имя включает проект: у MR разных репозиториев iid совпадают.
 */
function reviewWorktreePath(baseDir, mr) {
  const base = String(baseDir || '').trim().replace(/[\\/]+/g, '/').replace(/\/$/, '');
  if (!base || !mr?.iid) return '';
  const proj = String(mr.projectPath || '').replace(/[^\w.-]+/g, '_') || 'mr';
  return `${base}/mr-review-${proj}-${mr.iid}`;
}

/** История сессии Claude Code → записи лога ThreadWork (мои сообщения, ответы и действия Claude), последние max. */
function sessionToLog(text, max = 400) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line || !(line.includes('"type":"user"') || line.includes('"type":"assistant"'))) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.isSidechain) continue;
    const t = Date.parse(ev.timestamp) || 0;
    if (ev.type === 'user') {
      const s = cleanPromptText(ev.message?.content);
      if (s) out.push({ t, kind: 'user', text: s });
    } else if (ev.type === 'assistant') {
      for (const c of ev.message?.content || []) {
        if (c.type === 'text' && c.text?.trim()) out.push({ t, kind: 'text', text: c.text });
        else if (c.type === 'tool_use') out.push({ t, kind: 'tool', text: describeTool(c.name, c.input) });
      }
    }
  }
  return out.slice(-max);
}

function describeTool(name, input = {}) {
  switch (name) {
    case 'Bash': return `$ ${input.command}`;
    case 'Read': return `Читает ${input.file_path}`;
    case 'Edit': case 'MultiEdit': return `Правит ${input.file_path}`;
    case 'Write': return `Создаёт ${input.file_path}`;
    case 'Grep': return `Ищет «${input.pattern}»`;
    case 'Glob': return `Файлы ${input.pattern}`;
    case 'TodoWrite': return `План: ${(input.todos || []).map((t) => (t.status === 'completed' ? '✓ ' : '• ') + t.content).join('; ')}`;
    default: return `${name} ${JSON.stringify(input).slice(0, 200)}`;
  }
}

/** Имя ветки по шаблону: {key}-{line} → NHQ-6774-hq */
function branchName(template, key, line) {
  return String(template || '{key}-{line}').replace('{key}', key).replace('{line}', line).replace(/-+$/, '');
}

function projectForIssue(projects, issueKey) {
  const p = String(issueKey).split('-')[0].toUpperCase();
  return (projects || []).find((x) => String(x.jiraProject).trim().toUpperCase() === p) || null;
}

/** Линия (hq/dev) по целевой ветке MR в настройках репозитория. */
function lineForTarget(repoCfg, targetBranch) {
  const bases = repoCfg?.bases || {};
  return Object.keys(bases).find((line) => bases[line] === targetBranch) || targetBranch;
}

/** git@host:hq/hq.git, https://host/hq/hq.git, ssh://git@host:22/hq/hq → hq/hq */
function normalizeRepoUrl(url) {
  let s = String(url || '').trim().toLowerCase();
  const hadProto = /^[a-z+]+:\/\//.test(s);
  s = s.replace(/^[a-z+]+:\/\//, '');        // протокол
  const hadUser = /^[^@/]+@/.test(s);
  s = s.replace(/^[^@/]+@/, '');             // user@
  // хост срезаем, только если он есть: был протокол/user@ или первый сегмент похож на домен (git.netevia.dev:…)
  if (hadProto || hadUser || /^[^/:]+\.[^/:]+[:/]/.test(s)) s = s.replace(/^[^/:]+(:\d+)?[:/]/, '');
  return s.replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
}

/** URL сабмодулей из текста .gitmodules → нормализованные пути проектов. */
function submoduleProjects(gitmodulesText, baseProjectPath = '') {
  const out = [];
  for (const m of String(gitmodulesText || '').matchAll(/^\s*url\s*=\s*(.+)$/gm)) {
    let u = m[1].trim();
    if (u.startsWith('../') && baseProjectPath) {
      // относительный url — от url основного проекта, как в git: ../x от hq/hq → hq/x
      const parts = baseProjectPath.split('/');
      for (const seg of u.split('/')) {
        if (seg === '..') parts.pop();
        else if (seg && seg !== '.') parts.push(seg);
      }
      u = parts.join('/');
    }
    out.push(normalizeRepoUrl(u));
  }
  return out;
}

/**
 * Ветка уже смержена: HEAD ветки — последний коммит смерженного MR или один из его коммитов.
 * После squash-merge с удалением ветки её коммиты не попадают в целевую ветку, и push заново создал бы ветку
 * и draft MR с теми же коммитами (так появился дубль hq.tests!374 после !338). Новые коммиты после merge — не совпадение.
 * merged — [{ iid, sha, web_url, commits: [sha] }]. Возвращает такой MR или null.
 */
function mergedMrFor(headSha, merged) {
  const h = String(headSha || '').trim();
  if (!h) return null;
  return (merged || []).find((m) => m.sha === h || (m.commits || []).includes(h)) || null;
}

/**
 * Порядок пуша веток задачи: сначала сабмодули, потом репозитории, которые на них ссылаются.
 * Иначе указатель сабмодуля в MR родителя какое-то время смотрит на коммит, которого нет на сервере.
 * gitmodules — { [имя репозитория]: текст его .gitmodules }. Остальной порядок не меняется.
 */
function pushOrder(repos, gitmodules = {}) {
  const list = repos || [];
  const subs = new Set();
  for (const parent of list) {
    const inside = submoduleProjects(gitmodules[parent.name], normalizeRepoUrl(parent.gitlab));
    for (const x of list) if (x !== parent && inside.includes(normalizeRepoUrl(x.gitlab))) subs.add(x);
  }
  return [...list.filter((x) => subs.has(x)), ...list.filter((x) => !subs.has(x))];
}

// ---------- Время в часовом поясе (для отчёта к дейлику) ----------

/** Части даты в поясе tz: { y, mo, d, h, mi, wd } (wd: 0 = вс). */
function zonedParts(ts, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' });
  const p = Object.fromEntries(f.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, wd };
}

/** Локальное время в поясе tz → момент UTC (с учётом перехода на летнее/зимнее время). */
function zonedToUtc(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let ts = guess;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(ts, tz);
    const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
    ts = guess - (asUtc - ts);
  }
  return ts;
}

const ymd = (y, mo, d) => `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/**
 * Окно отчёта к дейлику на сегодня (в поясе tz):
 * date — сегодняшняя дата там; due — сегодня в time; from — time предыдущего рабочего дня (в пн — пятница).
 */
function dailyWindow(nowTs, { tz = 'America/New_York', time = '07:00', weekdaysOnly = true } = {}) {
  const [hh, mm] = String(time).split(':').map(Number);
  const t = zonedParts(nowTs, tz);
  const isWorkday = !weekdaysOnly || (t.wd >= 1 && t.wd <= 5);
  // предыдущий (рабочий) день
  let back = 1;
  const wdOf = (n) => new Date(Date.UTC(t.y, t.mo - 1, t.d - n)).getUTCDay();
  while (weekdaysOnly && [0, 6].includes(wdOf(back))) back++;
  const prev = new Date(Date.UTC(t.y, t.mo - 1, t.d - back));
  return {
    date: ymd(t.y, t.mo, t.d),
    isWorkday,
    due: zonedToUtc(t.y, t.mo, t.d, hh, mm, tz),
    from: zonedToUtc(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate(), hh, mm, tz),
    fromDate: ymd(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate()),
  };
}

/** Мои нерешённые треды в MR (тред мой, он resolvable и не решён) — для повторного раунда ревью. */
function myOpenThreads(discussions, me) {
  const out = [];
  for (const d of discussions || []) {
    const n = userNotes(d);
    if (!n.length) continue;
    const f = n[0];
    const l = n[n.length - 1];
    if (f.author?.username !== me || !f.resolvable || f.resolved) continue;
    out.push({ ...threadInfo(d, f, l), severity: findingSeverity(f.body), authorReplied: l.author?.username !== me });
  }
  return out;
}

// critical/major — серьёзность, при которой апрув не предлагаем
const SEV_WORD = '(critical|major|критич\\w*|мажор\\w*)';
const sevKey = (w) => (/^(critical|критич)/i.test(w) ? 'critical' : 'major');

/**
 * Сколько critical/major названо в тексте отчёта ревью или Summary: «1 critical / 2 major», «major: 1», «**major** — 2»,
 * «[major]». По каждой серьёзности — наибольшее найденное число (одно и то же могут назвать дважды).
 */
function severityCounts(text) {
  const s = String(text || '');
  const out = { critical: 0, major: 0 };
  const bump = (w, n) => { const k = sevKey(w); if (n > out[k]) out[k] = n; };
  for (const m of s.matchAll(new RegExp(`(\\d+)\\s*(?:[x×]\\s*)?[*_\`\\[]*\\s*${SEV_WORD}`, 'gi'))) bump(m[2], Number(m[1]));
  for (const m of s.matchAll(new RegExp(`${SEV_WORD}[*_\`\\]]*\\s*(?:[:=—–-]\\s*)?(\\d+)\\b`, 'gi'))) bump(m[1], Number(m[2]));
  // тег без числа: «опубликовано замечание [major] …» — хотя бы одно
  const tags = { critical: 0, major: 0 };
  for (const m of s.matchAll(new RegExp(`\\[${SEV_WORD}\\]`, 'gi'))) tags[sevKey(m[1])]++;
  for (const k of Object.keys(out)) if (tags[k] > out[k]) out[k] = tags[k];
  return out;
}

const NEGATIVE_VERDICT = /request(?:ed)?\s+changes|changes\s+requested|not\s+ready\s+(?:to|for)\s+merge|do\s+not\s+merge|needs?\s+(?:work|changes)|требует\s+доработ|не\s+готов\w*\s+к\s+(?:мерж|слиян)|нельзя\s+мерж/i;

/**
 * Можно ли предлагать апрув после ревью. discussions — треды MR из GitLab, me — мой логин, report — итоговый текст агента.
 * → { open: мои нерешённые треды, reasons: [почему апрув не предлагаем] }. Пустой reasons — можно спросить про апрув.
 * Смотрим не только на мои открытые треды: замечание могло уйти нерезолвабельной заметкой или не опубликоваться,
 * тогда о нём говорят только Summary и отчёт агента.
 */
function approvalBlockers({ discussions = [], me, report = '' }) {
  const reasons = [];
  const open = myOpenThreads(discussions, me);
  if (open.length) reasons.push(`моих открытых замечаний: ${open.length}`);
  // нерешённые critical/major других ревьюеров (/mr-review коллег) — тоже не повод апрувить
  const others = (discussions || []).filter((d) => {
    const n = userNotes(d);
    const f = n[0];
    return f && f.author?.username !== me && f.resolvable && !f.resolved && ['critical', 'major'].includes(findingSeverity(f.body));
  });
  if (others.length) reasons.push(`нерешённых critical/major от других ревьюеров: ${others.length}`);
  const fmt = (c) => [c.critical && `${c.critical} critical`, c.major && `${c.major} major`].filter(Boolean).join(', ');
  const summary = (discussions || []).flatMap((d) => d.notes || [])
    .filter((n) => !n.system && n.author?.username === me && /^mr-review\s+summary/i.test(String(n.body || '').trim()))
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || ''))).pop();
  const sc = severityCounts(summary?.body);
  if (sc.critical || sc.major) reasons.push(`в Summary ревью: ${fmt(sc)}`);
  const rc = severityCounts(report);
  if ((rc.critical || rc.major) && !(sc.critical || sc.major)) reasons.push(`в отчёте ревью: ${fmt(rc)}`);
  if (NEGATIVE_VERDICT.test(String(summary?.body || '')) || NEGATIVE_VERDICT.test(String(report || ''))) reasons.push('вердикт ревью — нужны изменения');
  return { open, reasons };
}

/**
 * Вопросы агента к человеку из итогового текста: строки «QUESTION: …» (так просим отвечать в промптах).
 */
function parseQuestions(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    // QUESTION: …, - QUESTION: …, **QUESTION**: …, **QUESTION:** …
    const m = line.match(/^\s*(?:[-*]\s+)?\**QUESTION\**\s*:\s*\**\s*(.+)$/i);
    if (m && m[1].trim()) out.push(m[1].trim());
  }
  return out;
}

// Компонент Jira «нет деплоя»: по правилу проекта не ставится вместе с другими
const NO_DEPLOY = 'No deploy';

/**
 * Строка «COMPONENTS: A; B» из отчёта агента → имена из списка компонентов проекта (регистр, кавычки и
 * разметка не важны, неизвестные отбрасываются). Берётся последняя такая строка. null — строки нет.
 */
function parseComponents(text, available) {
  let last = null;
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*(?:[-*]\s+)?[`*]*COMPONENTS[`*]*\s*:\s*(.*)$/i);
    if (m) last = m[1];
  }
  if (last === null) return null;
  const byLower = new Map((available || []).map((n) => [String(n).toLowerCase(), n]));
  const out = [];
  for (const raw of last.split(/[;,]/)) {
    const n = byLower.get(raw.replace(/[`*"«»']/g, '').trim().toLowerCase());
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Что поменять в компонентах задачи: только добавляем (чужие компоненты не снимаем).
 * Реальные компоненты вытесняют «No deploy»; «No deploy» ставится только на задачу без компонентов.
 * → { add: [], remove: [] }
 */
function planComponents(current, picked) {
  const cur = current || [];
  const real = (picked || []).filter((n) => n !== NO_DEPLOY);
  if (real.length) {
    return { add: real.filter((n) => !cur.includes(n)), remove: cur.includes(NO_DEPLOY) ? [NO_DEPLOY] : [] };
  }
  if ((picked || []).includes(NO_DEPLOY) && !cur.length) return { add: [NO_DEPLOY], remove: [] };
  return { add: [], remove: [] };
}

/**
 * Разбор ответа `claude -p "/usage"`: строки вида «Current session: 37% used · resets Dec 14, 3:30pm (Europe/Kyiv)».
 * → { limits: [{ key, label, used, left, resets }], details }
 */
function parseUsage(text) {
  const limits = [];
  const lines = String(text || '').split('\n');
  for (const line of lines) {
    // «Current session: 67% used · 3h 42m of 5h · resets Dec 15, 8pm» — между «used» и «resets» могут быть и другие части
    const m = line.match(/^\s*(Current [^:]+):\s*(\d+(?:\.\d+)?)%\s*used\b(.*)$/i);
    if (!m) continue;
    const r = m[3].match(/(?:^|[·•]|\s-)\s*resets\s+([^·•]+)/i);
    m[3] = r ? r[1] : '';
    const raw = m[1].trim();
    const used = Math.min(100, Math.round(parseFloat(m[2])));
    let label = raw;
    let key = raw.toLowerCase();
    if (/^current session$/i.test(raw)) { label = 'Сессия (5 ч)'; key = 'session'; }
    else {
      const w = raw.match(/^current week\s*\(([^)]+)\)$/i);
      if (w) {
        const model = w[1].trim();
        label = /^all models$/i.test(model) ? 'Неделя, все модели' : `Неделя, ${model}`;
        key = /^all models$/i.test(model) ? 'week' : `week:${model.toLowerCase()}`;
      }
    }
    limits.push({ key, label, used, left: 100 - used, resets: m[3] ? m[3].trim() : '' });
  }
  const i = lines.findIndex((l) => /contributing to your (limits|usage)/i.test(l));
  const details = i >= 0 ? lines.slice(i).join('\n').trim() : '';
  return { limits, details };
}

/**
 * Ответ планировщика: JSON (можно в ```json …```) с волнами задач, которые можно делать параллельно.
 * Приводит к виду { waves: [{ tasks, reason }], tasks: { KEY: {...} }, conflicts: [{ tasks, reason }], notes }
 * и гарантирует, что каждая задача из keys попала ровно в одну волну.
 */
function parsePlan(text, keys = []) {
  const s = String(text || '');
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  let raw = fenced ? fenced[1] : s;
  const a = raw.indexOf('{');
  const b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('Claude не вернул план в формате JSON');
  raw = raw.slice(a, b + 1);
  let j;
  try { j = JSON.parse(raw); } catch (e) { throw new Error(`План не разобрался как JSON: ${e.message}`); }
  const known = new Set(keys.map((k) => String(k).toUpperCase()));
  const seen = new Set();
  const waves = [];
  for (const w of Array.isArray(j.waves) ? j.waves : []) {
    const tasks = (Array.isArray(w.tasks) ? w.tasks : []).map((k) => String(k).toUpperCase())
      .filter((k) => (!known.size || known.has(k)) && !seen.has(k) && seen.add(k));
    if (tasks.length) waves.push({ tasks, reason: String(w.reason || '') });
  }
  const missing = [...known].filter((k) => !seen.has(k));
  if (missing.length) waves.push({ tasks: missing, reason: 'Claude не распределил эти задачи — проверь вручную' });
  const conflicts = (Array.isArray(j.conflicts) ? j.conflicts : [])
    .map((c) => ({ tasks: (c.tasks || []).map((k) => String(k).toUpperCase()), reason: String(c.reason || '') }))
    .filter((c) => c.tasks.length >= 2);
  const tasks = {};
  for (const [k, v] of Object.entries(j.tasks || {})) {
    const model = String(v?.model || '').toLowerCase();
    tasks[String(k).toUpperCase()] = {
      summary: String(v?.summary || ''), areas: Array.isArray(v?.areas) ? v.areas.map(String) : [],
      size: String(v?.size || ''), risk: String(v?.risk || ''),
      level: String(v?.level || '').toUpperCase(),
      model: ['sonnet', 'opus', 'haiku'].includes(model) ? model : '',
      modelReason: String(v?.modelReason || ''),
      questions: (Array.isArray(v?.questions) ? v.questions : []).map(String).filter((q) => q.trim()),
    };
  }
  return { waves, conflicts, tasks, notes: String(j.notes || '') };
}

/**
 * Новые замечания ревью, которые агент не опубликовал, а вернул на решение человеку:
 * блок ```json {"findings":[{severity,file,line,title,body}]}```. Нет блока → null (агент работал в обычном режиме).
 */
function parseFindings(text) {
  const s = String(text || '');
  const blocks = [...s.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]);
  for (const b of blocks.reverse()) {
    if (!/"findings"/.test(b)) continue;
    try {
      const j = JSON.parse(b.slice(b.indexOf('{'), b.lastIndexOf('}') + 1));
      return (Array.isArray(j.findings) ? j.findings : []).map((f) => ({
        severity: String(f.severity || '').toLowerCase(),
        file: String(f.file || ''),
        line: f.line ? Number(f.line) : null,
        title: String(f.title || ''),
        body: String(f.body || ''),
      })).filter((f) => f.title || f.body);
    } catch { /* следующий блок */ }
  }
  return null;
}

/** Переход «в работу» из списка переходов Jira: по целевому статусу (у NHQ переход зовётся «Ход запуска»). */
function pickInProgress(list) {
  return (list || []).find((x) => /^(в работе|in progress)$/i.test(x.to || ''))
    || (list || []).find((x) => x.toCategory === 'indeterminate' && !/review|testing|merge/i.test(x.to || ''))
    || null;
}

/**
 * Почему по задаче нельзя начать новую разработку: по одной из линий (hq/dev) Claude уже работает, в очереди
 * или ждёт ответа. Запуски плана и ревью не мешают. runs — запуски задачи. → текст причины или null.
 */
function devBusy(runs) {
  const r = (runs || []).find((x) => x.line !== "plan" && x.line !== "review"
    && (x.needsAnswer || ["running", "preparing", "queued"].includes(x.status)));
  if (!r) return null;
  return r.needsAnswer ? `Разработка уже идёт (${r.line}): Claude ждёт ответа в чате` : `Разработка уже идёт (${r.line}) — открой её чат`;
}

/** Для агента: обращаться к разработчику без рода (одной строкой, без %: идёт через cmd.exe). */
const NEUTRAL_NOTE = 'When you write to the developer in Russian, use gender-neutral wording: never guess their gender, avoid gendered past-tense verbs and adjectives about them (write «изменения готовы», «проверь, пожалуйста», «нужно проверить» instead of «ты сделал(а)», «ты прав(а)», «сам(а)»).';

/** Аргумент для cmd.exe (shell: true на Windows). */
function quoteCmdArg(a) {
  const s = String(a);
  if (/^[A-Za-z0-9_\-.:/\\=]+$/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

// ── Учёт времени Claude для Tempo ──────────────────────────────────────────

/** Виды работы Claude → названия значений атрибута Tempo. */
const CLAUDE_ACTIVITIES = {
  research: 'Claude AI Research',
  review: 'Claude AI Code review',
  development: 'Claude AI Development',
  testing: 'Claude AI Testing',
};

/** Команда Bash запускает тесты? (её время идёт в «Testing», а не в «Development») */
function isTestCommand(cmd) {
  return /(^|[\s;&|(])(dotnet(\.exe)?\s+test|(npm|yarn|pnpm)(\.cmd)?\s+(run\s+)?test|npx(\.cmd)?\s+(jest|vitest|playwright\s+test|mocha)|jest|vitest|pytest|go\s+test|mvn\w*\s+(\S+\s+)*test|gradlew?\w*\s+(\S+\s+)*test|node\s+--test)\b/i.test(String(cmd || ''));
}

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/**
 * Часы одного запуска Claude: делят фактическое время по видам работы.
 * main — основной вид (development | review); researchFirst — до первой правки файла идёт «Research»;
 * splitTesting — время команд с тестами уходит в «Testing».
 * onEvent получает разобранные строки stream-json, finish возвращает { вид: мс }.
 */
function createActivityClock(main, { researchFirst = false, splitTesting = false } = {}, start = Date.now()) {
  let phase = researchFirst ? 'research' : main;
  let phaseStart = start;
  const acc = {};
  const testByPhase = {};
  const tests = new Map();
  const add = (o, k, ms) => { if (ms > 0) o[k] = (o[k] || 0) + ms; };
  return {
    onEvent(ev, now = Date.now()) {
      if (ev?.type === 'assistant') {
        for (const c of ev.message?.content || []) {
          if (c.type !== 'tool_use') continue;
          if (phase === 'research' && EDIT_TOOLS.has(c.name)) { add(acc, 'research', now - phaseStart); phase = main; phaseStart = now; }
          if (splitTesting && c.name === 'Bash' && isTestCommand(c.input?.command)) tests.set(c.id, now);
        }
      } else if (ev?.type === 'user') {
        for (const c of ev.message?.content || []) {
          if (c.type === 'tool_result' && tests.has(c.tool_use_id)) {
            add(testByPhase, phase, now - tests.get(c.tool_use_id));
            tests.delete(c.tool_use_id);
          }
        }
      }
    },
    finish(now = Date.now()) {
      for (const t of tests.values()) add(testByPhase, phase, now - t);
      tests.clear();
      add(acc, phase, now - phaseStart);
      for (const [p, ms] of Object.entries(testByPhase)) {
        const moved = Math.min(ms, acc[p] || 0);
        acc[p] -= moved;
        if (!acc[p]) delete acc[p];
        add(acc, 'testing', moved);
      }
      return acc;
    },
  };
}

/** Дата YYYY-MM-DD и время HH:mm:ss в локальном поясе компьютера. */
function localDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function localTime(ms) {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');

/**
 * Найти в атрибутах Tempo (GET /work-attributes) список со значениями «Claude AI …».
 * Возвращает { key, name, values: { вид: значение }, missing: [названия] } или null.
 */
function matchClaudeAttribute(attrs) {
  let best = null;
  for (const a of attrs || []) {
    if (a.type !== 'STATIC_LIST') continue;
    const entries = (a.values || []).map((v) => ({ value: v, label: a.names?.[v] || v }));
    const values = {};
    for (const [kind, title] of Object.entries(CLAUDE_ACTIVITIES)) {
      const hit = entries.find((e) => norm(e.label) === norm(title) || norm(e.value) === norm(title));
      if (hit) values[kind] = hit.value;
    }
    const n = Object.keys(values).length;
    if (n && (!best || n > Object.keys(best.values).length)) {
      best = { key: a.key, name: a.name, values, missing: Object.entries(CLAUDE_ACTIVITIES).filter(([k]) => !values[k]).map(([, t]) => t) };
    }
  }
  return best;
}


/** Значения атрибутов ворклога Tempo: в ответе GET это { values: [{ key, value }] }, в теле POST/PUT — массив. */
function worklogAttrs(w) {
  const a = w?.attributes;
  return Array.isArray(a) ? a : (a?.values || []);
}

/**
 * Свой ворклог в той же задаче за ту же дату с тем же видом работы (значением атрибута) —
 * к нему дописывается время вместо новой записи. Другой вид работы или без атрибута не подходит.
 */
function findMergeableWorklog(worklogs, { issueId, accountId, date, attrKey, value }) {
  return (worklogs || []).find((w) =>
    String(w.issue?.id ?? w.issueId) === String(issueId)
    && (w.author?.accountId ?? w.authorAccountId) === accountId
    && w.startDate === date
    && worklogAttrs(w).some((a) => a.key === attrKey && a.value === value)) || null;
}

/** Тело PUT /worklogs/{id}: прежняя запись + добавленные секунды; комментарий дописывается, если новый. */
function mergedWorklogBody(w, { seconds, description }) {
  const add = Math.round(seconds);
  const old = String(w.description || '').trim();
  const extra = String(description || '').trim();
  const body = {
    issueId: Number(w.issue?.id ?? w.issueId), authorAccountId: w.author?.accountId ?? w.authorAccountId,
    timeSpentSeconds: (Number(w.timeSpentSeconds) || 0) + add,
    startDate: w.startDate, startTime: w.startTime || '09:00:00',
    description: !extra || old.includes(extra) ? old : (old ? old + '\n' + extra : extra),
    attributes: worklogAttrs(w).map(({ key, value }) => ({ key, value })),
  };
  // оплачиваемое время трогаем, только если оно у записи отличалось от потраченного
  if (w.billableSeconds != null && Number(w.billableSeconds) !== Number(w.timeSpentSeconds)) body.billableSeconds = Number(w.billableSeconds) + add;
  return body;
}

/** Имя вложения для диска: без путей и запрещённых в Windows символов, не длиннее 120. */
function safeFileName(name, fallback = 'file') {
  let n = String(name || '').split(/[\\/]/).pop().replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) n = '_' + n;
  if (!n) n = fallback;
  if (n.length > 120) { const ext = (n.match(/\.[^.]{1,10}$/) || [''])[0]; n = n.slice(0, 120 - ext.length) + ext; }
  return n;
}

/** Сообщение агенту с вложениями: текст пользователя + список путей, которые надо прочитать. */
function withAttachments(message, paths) {
  const text = String(message || '').trim();
  if (!paths?.length) return text;
  const list = paths.map((p) => '- ' + p).join('\n');
  return [text || 'Посмотри приложенные файлы.', '', 'Attached files (read them with the Read tool; images are viewable too):', list].join('\n');
}

// План задачи (кнопка «Составить план»): агент выводит его между маркерами, в Jira его публикует приложение
const TASK_PLAN_START = '=== PLAN ===';
const TASK_PLAN_END = '=== END PLAN ===';

/** Текст плана между маркерами (последний блок) или null. Незакрытый блок — до конца текста. */
function extractTaskPlan(text) {
  const s = String(text || '');
  const a = s.lastIndexOf(TASK_PLAN_START);
  if (a < 0) return null;
  const rest = s.slice(a + TASK_PLAN_START.length);
  const b = rest.indexOf(TASK_PLAN_END);
  const body = (b < 0 ? rest : rest.slice(0, b)).replace(/^\s*\n/, '').trimEnd();
  return body.trim() ? body : null;
}

// Подпись под планом, который ThreadWork публикует комментарием в Jira: по ней план находится снова
const TASK_PLAN_SIGNATURE = '_Prepared with Claude Code via ThreadWork._';

/**
 * Последний план задачи среди комментариев Jira (API v2, тело — wiki-разметка) по подписи ThreadWork.
 * → { text, at, id } без подписи и разделителя `----` перед ней, или null.
 */
function findJiraPlan(comments, signature = TASK_PLAN_SIGNATURE) {
  const list = (comments || []).filter((c) => String(c?.body || '').includes(signature));
  if (!list.length) return null;
  const c = list.reduce((a, b) => (Date.parse(b.created || 0) >= Date.parse(a.created || 0) ? b : a));
  const body = String(c.body);
  const text = body.slice(0, body.lastIndexOf(signature)).replace(/\s*-{4,}\s*$/, '').trim();
  return text ? { text, at: Date.parse(c.created || 0) || 0, id: c.id || null } : null;
}

/**
 * Какой план брать в разработку. planRun — запуск `KEY@plan` (или null), jiraPlan — из findJiraPlan.
 * План из сессии годен, когда в нём нет открытых вопросов (опубликован, ждёт решения о публикации
 * или от публикации отказались); из двух годных берётся более свежий. Пока план составляется или
 * ждёт ответа на вопросы — разработку не начинаем, даже если в Jira лежит старый план.
 * → { ok: true, source: 'session'|'jira', text, at, published } | { ok: false, reason }
 */
function pickTaskPlan(planRun, jiraPlan) {
  const ask = planRun?.planAsk;
  if (planRun && ['queued', 'preparing', 'running'].includes(planRun.status)) return { ok: false, reason: 'busy' };
  if (planRun?.needsAnswer || ask?.state === 'draft') return { ok: false, reason: 'questions' };
  const local = ask?.text && ['ask', 'published', 'declined'].includes(ask.state)
    ? { ok: true, source: 'session', text: ask.text, at: ask.at || 0, published: ask.state === 'published' } : null;
  const jira = jiraPlan?.text ? { ok: true, source: 'jira', text: jiraPlan.text, at: jiraPlan.at || 0, published: true } : null;
  if (local && jira) return jira.at > (ask.publishedAt || local.at) ? jira : local;
  return local || jira || { ok: false, reason: 'none' };
}

/** Строки таблицы Markdown `| a | b |` → ячейки. */
function mdCells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

/** Инлайн-разметка Markdown → Jira wiki: **b** → *b*, `x` → {{x}}, [t](u) → [t|u], ~~s~~ → -s-. */
function mdInline(text) {
  const codes = [];
  let t = String(text).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '[$1|$2]')
    .replace(/\*\*([^*]+)\*\*/g, '\u0001$1\u0001')
    .replace(/__([^_]+)__/g, '\u0001$1\u0001')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, '$1_$2_')
    .replace(/~~([^~]+)~~/g, '-$1-')
    .replace(/\u0001/g, '*');
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => `{{${codes[+i].replace(/([{}])/g, '\\$1')}}}`);
}

/** Markdown плана → разметка Jira wiki (REST API v2 комментариев). */
function markdownToJiraWiki(md) {
  const out = [];
  let inCode = false;
  for (const line of String(md || '').replace(/\r\n/g, '\n').split('\n')) {
    const fence = line.match(/^\s*```\s*([\w+-]*)\s*$/);
    if (fence) {
      out.push(inCode ? '{code}' : (fence[1] ? `{code:${fence[1]}}` : '{code}'));
      inCode = !inCode;
      continue;
    }
    if (inCode) { out.push(line); continue; }
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { out.push(`h${m[1].length}. ${mdInline(m[2].replace(/\s*#+\s*$/, ''))}`); continue; }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = mdCells(line);
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) {
        // разделитель под заголовком: предыдущая строка таблицы — заголовок
        const prev = out[out.length - 1];
        if (prev?.startsWith('|') && !prev.startsWith('||')) out[out.length - 1] = '||' + mdCells(prev).join('||') + '||';
        continue;
      }
      out.push('| ' + cells.map(mdInline).join(' | ') + ' |');
      continue;
    }
    if ((m = line.match(/^(\s*)[-*+]\s+(?:\[([ xX])\]\s+)?(.*)$/))) {
      const depth = Math.floor(m[1].replace(/\t/g, '  ').length / 2) + 1;
      const box = m[2] === undefined ? '' : (m[2] === ' ' ? '☐ ' : '☑ ');
      out.push(`${'*'.repeat(depth)} ${box}${mdInline(m[3])}`);
      continue;
    }
    if ((m = line.match(/^(\s*)\d+[.)]\s+(.*)$/))) {
      const depth = Math.floor(m[1].replace(/\t/g, '  ').length / 2) + 1;
      out.push(`${'#'.repeat(depth)} ${mdInline(m[2])}`);
      continue;
    }
    if ((m = line.match(/^>\s?(.*)$/))) { out.push(`bq. ${mdInline(m[1])}`); continue; }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('----'); continue; }
    out.push(mdInline(line));
  }
  if (inCode) out.push('{code}');
  return out.join('\n');
}

// Режимы разрешений, которые принимает claude --permission-mode
const PERMISSION_MODES = ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan', 'default'];
/**
 * Аргументы режима разрешений агента. Пусто (или неизвестное значение) — флаг не передаём,
 * и действует defaultMode из ~/.claude/settings.json: агенту разрешено то же, что пользователю в Claude Code.
 */
function permissionArgs(mode) {
  return PERMISSION_MODES.includes(mode) ? ['--permission-mode', mode] : [];
}

/**
 * Разобрать результаты mapLimit по очереди ревью: null — задачу пропускаем (ревьюить нечего),
 * { error } — запрос в GitLab упал; такие задачи не ломают всю очередь, а уходят в failed.
 */
function splitQueueResults(queue, results) {
  const items = [];
  const failed = [];
  results.forEach((r, n) => {
    if (!r) return;
    if (r.error || !Array.isArray(r.mrs)) failed.push({ key: queue[n]?.key, error: r.error || 'нет данных' });
    else items.push(r);
  });
  return { items, failed };
}

module.exports = {
  PERMISSION_MODES, permissionArgs, splitQueueResults,
  safeFileName, withAttachments,
  effortFor, lastEffort, modelCatalog,
  CLAUDE_ACTIVITIES, isTestCommand, createActivityClock, localDate, localTime, matchClaudeAttribute, findMergeableWorklog, mergedWorklogBody,
  extractKeys, mapMrsToIssues, shortRef, projectPath, authorThreads, myReview, mergeBlockers, reviewLevel, mrReviewStatus,
  statusHints, timeProgress, fmtDuration, parseDuration, parseStreamLine, updateContext, sessionMeta, sessionStats, updateAgents, wallClockTime, sessionIssueKey, sessionToLog, isUnder, defaultWorktreesDir, isAuthError, resolveWikiDir, devWorktreePath, reviewWorktreePath, describeTool, branchName,
  projectForIssue, lineForTarget, quoteCmdArg, normalizeRepoUrl, submoduleProjects, pushOrder, mergedMrFor,
  zonedParts, zonedToUtc, dailyWindow, utc, parseQuestions, myOpenThreads, severityCounts, approvalBlockers, parseUsage, NEUTRAL_NOTE, parsePlan, parseFindings,
  pickInProgress, devBusy, NO_DEPLOY, parseComponents, planComponents,
  TASK_PLAN_START, TASK_PLAN_END, extractTaskPlan, markdownToJiraWiki, TASK_PLAN_SIGNATURE, findJiraPlan, pickTaskPlan,
};
