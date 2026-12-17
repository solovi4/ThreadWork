const { spawn, execFile } = require('child_process');
const { app } = require('electron');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const store = require('./store.cjs');
const jira = require('./jira.cjs');
const gitlab = require('./gitlab.cjs');
const prompts = require('./prompt.cjs');
const { isAuthError } = require('./logic.cjs');
const { parseStreamLine, permissionArgs, branchName, projectForIssue, lineForTarget, quoteCmdArg, normalizeRepoUrl, submoduleProjects, pushOrder, mergedMrFor, parseQuestions, approvalBlockers, NEUTRAL_NOTE, parseFindings, createActivityClock, updateContext, updateAgents, wallClockTime, sessionMeta, sessionStats, sessionToLog, isUnder, reviewWorktreePath, devWorktreePath, resolveWikiDir, effortFor, lastEffort, safeFileName, withAttachments, parseComponents, planComponents, extractTaskPlan, markdownToJiraWiki, TASK_PLAN_START, TASK_PLAN_END, TASK_PLAN_SIGNATURE, findJiraPlan, pickTaskPlan } = require('./logic.cjs');
const summarizer = require('./summary.cjs');

// вложения из чата: не больше 10 файлов по 25 МБ за сообщение
const MAX_ATTACH_COUNT = 10;
const MAX_ATTACH_BYTES = 25 * 1024 * 1024;
const attachDir = (r) => path.join(app.getPath('userData'), 'attachments', String(r.id).replace(/[^\w.-]/g, '_'));

/** ~/.claude/settings.json — чтобы показать усилие (effort), которое Claude Code возьмёт по умолчанию. */
function ccSettings() {
  try { return JSON.parse(fs.readFileSync(path.join(require('os').homedir(), '.claude', 'settings.json'), 'utf8')); } catch { return {}; }
}
const timelog = require('./timelog.cjs');

// /mr-review спрашивает через AskUserQuestion, а в фоне спросить некого — передаём заранее данное разрешение.
// Одной строкой и без %: аргумент идёт через cmd.exe.
const REVIEW_SYSTEM_PROMPT = [
  'This is a non-interactive run started from the ThreadWork desktop app; AskUserQuestion is unavailable and nobody will answer questions.',
  'The user has pre-authorized posting: at step 9 of /mr-review choose "Post all" and post every finding without asking;',
  'at step 12 post the Summary note, re-run the merge gate, and KEEP the review worktree - do NOT remove it (choose the option that keeps the worktree; the user removes worktrees themselves) and give its path in the final report.',
  'Never switch the branch of the main working tree. If something is unclear, make the safest reasonable choice and mention it in the final report.',
  'Other reviews may run in parallel in this same clone: if a git command fails because a .lock file exists or another git process is running, wait a few seconds and retry the same command, up to 3 times.',
  'Finish with a short report in Russian: how many findings by severity were posted, the verdict, and the MR link.',
].join(' ');
// worktree ревью никогда не удаляем (просьба пользователя: удаляет вручную) — и у своих MR, и у чужих
const REVIEW_SELF_SYSTEM_PROMPT = REVIEW_SYSTEM_PROMPT;
// Сборка и тесты .NET Framework из skill threadwork-develop (MSBuild, vstest) — добавляются к разрешённым командам разработки
// Чтение Jira/Confluence через коннекторы claude.ai: в режиме -p инструмент вне --allowedTools отклоняется,
// и агент считал коннектор «не авторизованным». Остальное (в том числе запись в Jira) — по разрешениям из ~/.claude/settings.json.
const JIRA_READ_TOOLS = ["claude_ai_Atlassian", "claude_ai_Atlassian_MCP"].flatMap((srv) => [
  "getJiraIssue", "searchJiraIssuesUsingJql", "listJiraIssueComments", "getJiraIssueRemoteIssueLinks", "getAccessibleAtlassianResources",
  "atlassianUserInfo", "getConfluencePage", "searchConfluenceUsingCql", "searchConfluence", "getConfluenceContent", "search", "fetch",
].map((t) => `mcp__${srv}__${t}`)).join(" ");
// План задачи: файлы, история git, Jira/Confluence — поверх разрешений Claude Code пользователя (промпт просит ничего не менять)
const PLAN_TOOLS = ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git grep:*)', 'Bash(git blame:*)', 'Bash(ls:*)', ...JIRA_READ_TOOLS.split(' ')].join(',');
const PLAN_SIGNATURE = TASK_PLAN_SIGNATURE; // план в Jira — на английском
// почему разработку без плана не начинаем (pickTaskPlan → reason)
const PLAN_BLOCK = {
  none: 'У задачи нет плана. Сначала составь его кнопкой «📝 План» — разработка пойдёт по нему.',
  questions: 'В плане задачи остались вопросы — ответь на них в чате плана.',
  busy: 'План задачи ещё составляется — дождись его.',
};
const DEV_EXTRA_TOOLS = 'Bash(MSBuild.exe:*) Bash(msbuild:*) Bash(vstest.console.exe:*) Bash(nuget:*) Bash(cd:*) Bash(ls:*) Bash(cat:*)' + ' ' + JIRA_READ_TOOLS;

/** Текст skill threadwork-develop без frontmatter: сначала пользовательская версия (~/.claude/skills), потом встроенная. */
function loadSkill() {
  const candidates = [
    path.join(require('os').homedir(), '.claude', 'skills', 'threadwork-develop', 'SKILL.md'),
    path.join(__dirname, '..', 'skills', 'threadwork-develop', 'SKILL.md'),
  ];
  for (const p of candidates) {
    try { return fs.readFileSync(p, 'utf8').replace(/^---[\s\S]*?\n---\s*\n/, '').trim(); } catch { /* следующий */ }
  }
  return '';
}

// Раунд 3+ ревью: новые замечания не публикуются, а возвращаются человеку на решение (одной строкой, без %: идёт через cmd.exe)
const REVIEW_ASK_SYSTEM_PROMPT = [
  'This is a non-interactive run started from the ThreadWork desktop app; AskUserQuestion is unavailable and nobody will answer questions.',
  'This MR already had two or more review rounds, so NEW findings must NOT be posted automatically: the human decides.',
  'Do the follow-up recheck of the earlier threads as instructed (resolve fixed ones, reply on unfixed ones) - that part is pre-authorized.',
  'Then: if there are NO new findings, post the Summary note and re-run the merge gate (step 12) and KEEP the review worktree (do not remove it).',
  'If there ARE new findings: post none of them, do not post the Summary, keep the review worktree, and end your answer with a fenced json block',
  '{"findings":[{"severity":"critical|major|minor|trivial","file":"path or empty","line":123,"title":"short title","body":"the exact comment body you would post, starting with mr-review [severity]"}]} and stop.',
  'Never switch the branch of the main working tree. Report in Russian.',
].join(' ');

const REVIEW_TOOLS = 'Bash(glab mr view:*),Bash(glab api:*),Bash(glab mr note:*),Bash(git fetch:*),Bash(git worktree:*),Bash(git remote:*),Bash(git submodule:*),Bash(git checkout --detach:*),Bash(git diff:*),Bash(git show:*),Bash(git ls-tree:*),Bash(git log:*),Bash(jq:*),Bash(grep:*),Bash(cd:*),Read,Grep,Glob,' + JIRA_READ_TOOLS.replace(/ /g, ',');

const MAX_LOG = 1000;
const isWin = process.platform === 'win32';
const ACTIVE = ['preparing', 'running'];

function run(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${cmd} ${args.join(' ')}: ${(stderr || err.message).trim().slice(0, 800)}`));
      resolve(stdout.trim());
    });
  });
}
const git = (cwd, args) => run('git', ['-C', cwd, ...args]);

/** Удалить папку целиком, включая read-only файлы git на Windows. */
function rmForce(dir) {
  if (!fs.existsSync(dir)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    const walk = (p) => {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        const f = path.join(p, e.name);
        try { fs.chmodSync(f, 0o666); } catch { /* ignore */ }
        if (e.isDirectory()) walk(f);
      }
    };
    walk(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Итог одного процесса Claude → статус запуска. */
function statusOf(out) {
  if (out.stopped) return 'stopped';
  if (out.result) return out.result.isError ? 'failed' : 'done';
  return out.code === 0 ? 'done' : 'failed';
}
const gitOk = (cwd, args) => git(cwd, args).then(() => true, () => false);

/** Папка worktree, где ветка уже открыта (git worktree list), или null. */
async function worktreeOf(repoPath, branch) {
  const out = await git(repoPath, ['worktree', 'list', '--porcelain']).catch(() => '');
  let cur = null;
  for (const line of String(out).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) cur = line.slice(9).trim();
    else if (line === `branch refs/heads/${branch}` && cur && fs.existsSync(cur)) return cur;
  }
  return null;
}

/**
 * Рабочее место агента = задача + линия (hq/dev): папка worktreesDir/KEY-line с подпапкой на каждый репозиторий.
 * Все запуски по этой задаче и линии (разработка, конфликт, замечания, уточнения) идут в одной сессии Claude.
 */
class DevRunner extends EventEmitter {
  constructor() {
    super();
    this.runs = new Map();
    this.procs = new Map();
    for (const r of store.getState('runs', [])) {
      if (ACTIVE.includes(r.status) || r.status === 'queued') r.status = 'interrupted';
      r.pending = null;
      // подключённые раньше сессии: контекст, стоимость и время берём из файла сессии, если их ещё нет
      if (r.imported?.file && !r.context && fs.existsSync(r.imported.file)) {
        try {
          const st = sessionStats(fs.readFileSync(r.imported.file, 'utf8'));
          if (st.context) r.context = { ...st.context, tag: '', at: Date.now() };
          if (!r.costUsd) r.costUsd = st.costUsd;
          if (!r.agentMs) r.agentMs = st.agentMs;
        } catch { /* не критично */ }
      }
      this.runs.set(r.id, r);
    }
  }

  list() { return [...this.runs.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)); }
  get(id) { return this.runs.get(id); }
  activeCount() { return [...this.runs.values()].filter((r) => ACTIVE.includes(r.status)).length; }

  /** Сколько секунд агент работал по задаче (для блока «Время»). */
  agentSecondsByKey() {
    const out = {};
    for (const r of this.runs.values()) out[r.key] = (out[r.key] || 0) + Math.round((r.agentMs || 0) / 1000);
    return out;
  }

  touch(r) {
    r.updatedAt = Date.now();
    this.emit('update', this.summary(r));
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => store.setState('runs', this.list()), 1000);
  }

  /** Без полного лога — для списков. */
  summary(r) {
    const { log, ...rest } = r;
    return { ...rest, logSize: log.length };
  }

  log(r, entry) {
    r.log.push({ t: Date.now(), ...entry });
    if (r.log.length > MAX_LOG) r.log.splice(0, r.log.length - MAX_LOG);
    if (entry.kind === 'text' || entry.kind === 'result') r.lastText = entry.text.slice(0, 400);
    this.touch(r);
  }

  ensureRun(key, line, summary) {
    const id = `${key}@${line}`;
    let r = this.runs.get(id);
    if (!r) {
      const dir = path.join(store.getSettings().dev.worktreesDir, `${key}-${line}`);
      r = { id, key, line, summary: summary || '', dir, repos: [], log: [], createdAt: Date.now(), status: 'idle', agentMs: 0, costUsd: 0 };
      this.runs.set(id, r);
    }
    if (summary) r.summary = summary;
    return r;
  }

  enqueue(r, job, note) {
    if (ACTIVE.includes(r.status) || r.status === 'queued') throw new Error(`По ${r.key} (${r.line}) агент уже занят — дождитесь окончания или остановите`);
    r.pending = job;
    r.kind = job.kind;
    r.status = 'queued';
    r.error = null;
    r.authError = false;
    r.stopRequested = false;
    r.needsAnswer = false; // ответ или новое задание снимают «ждёт ответа»
    r.questions = [];
    if (job.kind === 'review') { r.approvalAsks = []; r.findingAsks = []; }
    if (job.kind === 'plan') r.planAsk = null;
    r.report = '';
    this.log(r, { kind: 'user', text: note });
    this.pump();
    return this.summary(r);
  }

  /**
   * Новая разработка задачи: по линии (hq/dev) на каждую выбранную, в выбранных репозиториях.
   * opts.model — модель, выбранная анализом; opts.answers — ответы разработчика на вопросы анализа;
   * opts.plan — план задачи из findPlan (кнопка «В разработку» без него не запускает).
   */
  startTask(key, lines, repoNames, summary, opts = {}) {
    return lines.map((line) => {
      const r = this.runFor(key, line, summary);
      if (opts.model !== undefined) r.model = opts.model || '';
      const plan = opts.plan?.ok ? { text: opts.plan.text, source: opts.plan.source } : null;
      return this.enqueue(r, { kind: 'task', repoNames, model: opts.model, answers: opts.answers || '', plan },
        `Разработка задачи (${line}): ${repoNames.join(', ')}${opts.model ? ` · модель ${opts.model}` : ''}${plan ? ` · по плану ${plan.source === 'jira' ? 'из Jira' : 'из сессии плана'}` : ''}`);
    });
  }

  /**
   * План задачи (любой, в том числе без кода): агент читает задачу, вики и код и выводит план; без вопросов
   * ThreadWork публикует его комментарием в Jira (сам агент в Jira не пишет). Запуск `<KEY>@plan`, без worktree.
   */
  startPlan(key, summary) {
    const r = this.ensureRun(key, 'plan', summary);
    // папка задач не задана — рабочая папка плана в данных приложения (worktree плану не нужен)
    if (!store.getSettings().dev.worktreesDir) r.dir = path.join(app.getPath('userData'), 'plans', key);
    return this.enqueue(r, { kind: 'plan' }, 'Составить план задачи');
  }

  /**
   * План задачи для разработки: из сессии плана `KEY@plan` или из комментария ThreadWork в Jira (что свежее).
   * issue — уже загруженная задача (иначе загружается). → pickTaskPlan + message, если плана нет.
   */
  async findPlan(key, issue) {
    const run = this.runs.get(`${key}@plan`) || null;
    let jiraPlan = null;
    try {
      const full = issue || await jira.getIssue(key);
      jiraPlan = findJiraPlan(full.fields?.comment?.comments);
    } catch (e) {
      if (!run?.planAsk) throw new Error(`Не удалось прочитать комментарии ${key} в Jira, чтобы найти план: ${e.message}`);
    }
    const p = pickTaskPlan(run, jiraPlan);
    return p.ok ? { ...p, planRunId: run?.id || null } : { ...p, message: PLAN_BLOCK[p.reason], planRunId: run?.id || null };
  }

  /** Опубликовать план комментарием в Jira (yes) или отказаться (no). */
  async publishPlan(id, yes) {
    const r = this.runs.get(id);
    const ask = r?.planAsk;
    if (!ask || ask.state !== 'ask') throw new Error('План для публикации не найден');
    if (!yes) {
      ask.state = 'declined';
      this.log(r, { kind: 'user', text: 'План в Jira не публикую' });
      return ask;
    }
    const res = await jira.addComment(r.key, `${markdownToJiraWiki(ask.text)}\n\n----\n${PLAN_SIGNATURE}`);
    const base = String(store.getSettings().jira?.baseUrl || '').replace(/\/+$/, '');
    ask.state = 'published';
    ask.publishedAt = Date.now();
    ask.commentId = res?.id || null;
    ask.url = base ? `${base}/browse/${r.key}${res?.id ? `?focusedCommentId=${res.id}` : ''}` : '';
    this.log(r, { kind: 'info', text: `Jira: план опубликован комментарием к ${r.key}` });
    return ask;
  }

  /** После запуска плана: план есть и вопросов нет → ждём подтверждения человека кнопкой в чате; сам не публикуем. */
  async handlePlan(r) {
    const text = extractTaskPlan(r.report);
    if (!text) {
      if (!r.needsAnswer) this.log(r, { kind: 'error', text: `Claude не вывел план между ${TASK_PLAN_START} и ${TASK_PLAN_END} — попроси в чате вывести его целиком` });
      return;
    }
    r.planAsk = { text, state: r.needsAnswer ? 'draft' : 'ask', at: Date.now() };
  }

  /** Папка и доступы сессии плана: рабочая папка запуска, клоны проекта (только чтение), вики. */
  async planWorkspace(r, project) {
    fs.mkdirSync(r.dir, { recursive: true });
    const repos = [];
    for (const repo of project.repos || []) {
      try {
        const p = await this.resolveRepoPath(repo);
        if (!repos.some((x) => path.resolve(x.path) === path.resolve(p))) repos.push({ name: repo.name, path: p });
      } catch { /* клона нет — план без этого репозитория */ }
    }
    return repos;
  }

  /** Разрешить конфликт MR с целевой веткой. mr: { key, ref, projectPath, source_branch, target_branch } */
  /**
   * Запуск задачи для работы по MR (конфликт, замечания): если к задаче подключена сессия Claude Code —
   * продолжаем её (там весь контекст), иначе обычный запуск key@line.
   */
  runFor(key, line, summary) {
    const imported = [...this.runs.values()].filter((x) => x.key === key && x.imported && x.sessionId)
      .sort((a, b) => (b.imported.at || 0) - (a.imported.at || 0))[0];
    return imported || this.ensureRun(key, line, summary);
  }

  resolveConflict(mr) {
    const { project, repo } = this.repoForMr(mr);
    const line = this.lineFor(repo, mr);
    return this.enqueue(this.runFor(mr.key, line, mr.summary), { kind: 'conflict', mr, repoName: repo.name, repo, project },
      `Разрешить конфликт ${mr.ref} с ${mr.target_branch}`);
  }

  /** Исправить замечания по MR. threads — выбранные треды (обычно от Duo). */
  fixThreads(mr, threads, conflict = false) {
    const { repo } = this.repoForMr(mr);
    const line = this.lineFor(repo, mr);
    return this.enqueue(this.runFor(mr.key, line, mr.summary), { kind: 'threads', mr, threads, repoName: repo.name, repo, conflict: !!conflict },
      `Исправить ${threads.length} замечани${threads.length === 1 ? 'е' : 'й'}${conflict ? ` и конфликт с ${mr.target_branch}` : ''} в ${mr.ref}`);
  }

  /** Ревью всех MR задачи командой /mr-review с публикацией замечаний. mrs: [{ key, ref, url, projectPath, ... }] */
  startReview(key, summary, mrs, model, self = false, effort = '') {
    const id = `review:${key}`;
    let r = this.runs.get(id);
    if (!r) {
      r = { id, key, line: 'review', kind: 'review', summary: summary || '', dir: null, repos: [], log: [], createdAt: Date.now(), status: 'idle', agentMs: 0, costUsd: 0 };
      this.runs.set(id, r);
    }
    if (summary) r.summary = summary;
    r.self = !!self;
    r.effort = effort || '';
    return this.enqueue(r, { kind: 'review', mrs, model: model || '' },
      `${self ? 'Саморевью' : 'Ревью'} (параллельно): ${mrs.map((m) => m.ref).join(', ')} · модель: ${model || 'по умолчанию Claude Code'} · усилие: ${effort || 'по умолчанию Claude Code'}`);
  }

  /** Корень локального клона, из которого /mr-review может ревьюить MR (сам проект или его сабмодуль). */
  async reviewRoot(mr) {
    const project = projectForIssue(store.getSettings().projects, mr.key);
    const target = normalizeRepoUrl(mr.projectPath);
    const paths = [...new Set((project?.repos || []).map((x) => x.path).filter((p) => p && fs.existsSync(p)))];
    for (const p of paths) {
      const origin = normalizeRepoUrl(await git(p, ['remote', 'get-url', 'origin']).catch(() => ''));
      if (origin === target) return p;
      let gm = '';
      try { gm = fs.readFileSync(path.join(p, '.gitmodules'), 'utf8'); } catch { /* нет сабмодулей */ }
      if (submoduleProjects(gm, origin).includes(target)) return p;
    }
    return null;
  }

  /** Клон репозитория в папке с проектами (вложенность до 2 уровней), у которого origin = projectPath. */
  async findClone(projectPath) {
    const base = store.getSettings().review.reposDir;
    if (!base || !fs.existsSync(base)) return null;
    const target = normalizeRepoUrl(projectPath);
    const dirs = [];
    const listDirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => path.join(p, d.name)); } catch { return []; } };
    for (const d1 of listDirs(base)) {
      if (fs.existsSync(path.join(d1, '.git'))) dirs.push(d1);
      else for (const d2 of listDirs(d1)) if (fs.existsSync(path.join(d2, '.git'))) dirs.push(d2);
    }
    for (const d of dirs) {
      const origin = normalizeRepoUrl(await git(d, ['remote', 'get-url', 'origin']).catch(() => ''));
      if (origin === target) return d;
    }
    return null;
  }

  /** Репозиторий с командой /mr-review (её текст и контекст-файлы HQ берутся оттуда для чужих репозиториев). */
  commandSource() {
    const paths = store.getSettings().projects.flatMap((p) => p.repos.map((r) => r.path)).filter(Boolean);
    return paths.find((p) => fs.existsSync(path.join(p, '.claude', 'commands', 'mr-review.md'))) || null;
  }

  /** Где и как ревьюить MR: { cwd, inline, how, cleanup? } */
  async reviewTarget(r, mr) {
    const root = await this.reviewRoot(mr);
    if (root) return { cwd: root, inline: false, how: `клон проекта ${root}` };
    const found = await this.findClone(mr.projectPath);
    if (found) return { cwd: found, inline: !fs.existsSync(path.join(found, '.claude', 'commands', 'mr-review.md')), how: `найден клон ${found}` };

    const { host } = store.getSettings().gitlab;
    // своя папка на каждый MR: параллельные ревью двух MR одного репозитория не должны делить клон
    const dir = path.join(store.getSettings().dev.worktreesDir, '_review-clones', `${mr.projectPath}__${mr.ref}`.replace(/[^\w.-]+/g, '_'));
    rmForce(dir);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    this.log(r, { kind: 'info', text: `${mr.ref}: клона ${mr.projectPath} нет — клонирую во временную папку` });
    await run('git', ['clone', '--quiet', `https://${host}/${mr.projectPath}.git`, dir]);
    return { cwd: dir, inline: true, how: `временный клон ${dir}`, cleanup: () => rmForce(dir) };
  }

  /**
   * Файлы ревью из актуальных веток на сервере, а не из ветки, открытой в локальном клоне:
   * команда /mr-review и контекст проектов — из основной ветки (origin/HEAD, у hq/hq это hq);
   * правила ревью — из ветки, куда вливается MR (если ревью идёт в клоне репозитория MR), иначе из основной.
   * Рабочая папка не меняется: только git fetch и git show.
   */
  /**
   * Мои нерешённые треды в MR (свежие, прямо из GitLab), стоит ли мой апрув и почему апрув предлагать нельзя
   * (reasons: открытые треды, critical/major в Summary или в отчёте агента report, вердикт «нужны изменения»).
   */
  async myReviewState(mr, report = '') {
    const me = (await gitlab.me()).username;
    const base = `projects/${encodeURIComponent(mr.projectPath)}/merge_requests/${mr.iid}`;
    const [disc, appr] = await Promise.all([gitlab.api(`${base}/discussions?per_page=100`), gitlab.api(`${base}/approvals`)]);
    // раунд ревью = моя заметка «mr-review Summary»; после двух раундов новые замечания идут мне на решение
    const rounds = (disc || []).flatMap((d) => d.notes || [])
      .filter((n) => !n.system && n.author?.username === me && /^mr-review\s+summary/i.test(String(n.body || '').trim())).length;
    const { open, reasons } = approvalBlockers({ discussions: disc || [], me, report });
    return {
      open, reasons,
      approvedByMe: (appr?.approved_by || []).some((a) => a.user?.username === me),
      rounds,
    };
  }

  /** Ответ на вопрос «ставить апрув?»: yes — POST approve в GitLab, только по кнопке пользователя. */
  async answerApproval(id, ref, yes) {
    const r = this.runs.get(id);
    const ask = r?.approvalAsks?.find((a) => a.ref === ref);
    if (!ask) throw new Error('Вопрос об апруве не найден');
    if (yes) {
      await gitlab.api(`projects/${encodeURIComponent(ask.projectPath)}/merge_requests/${ask.iid}/approve`, { method: 'POST' });
      ask.state = 'approved';
      this.log(r, { kind: 'user', text: `Апрув поставлен: ${ref}` });
    } else {
      ask.state = 'declined';
      this.log(r, { kind: 'user', text: `Апрув не ставлю: ${ref}` });
      this.pickReviewSession(r, ref);
    }
    this.touch(r);
    return ask;
  }

  /**
   * Чат ревью продолжает сессию выбранного MR. При ревью нескольких MR сессий несколько, и без выбора
   * поле ввода было мёртвым («Сессии ещё нет»): после «Нет» на апрув сказать Claude, что не так, было некуда.
   */
  pickReviewSession(r, ref) {
    const s = (r.reviewSessions || []).find((x) => x.ref === ref);
    if (!s?.sessionId) return false;
    r.sessionId = s.sessionId;
    r.cwd = s.cwd;
    r.chatRef = ref;
    this.touch(r);
    return true;
  }

  /** Выбор MR для чата ревью (кнопкой над полем ввода). */
  selectReviewSession(id, ref) {
    const r = this.runs.get(id);
    if (!r) throw new Error('Запуск не найден');
    if (ACTIVE.includes(r.status) || r.status === 'queued') throw new Error('Ревью ещё идёт — дождись окончания');
    if (!this.pickReviewSession(r, ref)) throw new Error(`Сессии ревью ${ref} нет`);
    return this.summary(r);
  }

  async reviewAssets(r, mr, target) {
    const src = this.commandSource();
    if (!src) throw new Error('Не найдена команда /mr-review: ни в одном репозитории из Настройки → Проекты нет .claude/commands/mr-review.md');
    const defRef = (await git(src, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => 'origin/hq')).trim();
    const defBranch = defRef.replace(/^origin\//, '');
    await git(src, ['fetch', '--quiet', 'origin', defBranch]);
    const show = (cwd, ref, file) => git(cwd, ['show', `${ref}:${file}`]).catch(() => null);
    const sha = (await git(src, ['rev-parse', '--short', defRef]).catch(() => '')).trim();

    const cmd = await show(src, defRef, '.claude/commands/mr-review.md');
    if (!cmd) throw new Error(`На ${defRef} нет .claude/commands/mr-review.md`);
    const ctx = await show(src, defRef, '.claude/mr-review/projects-and-responsibilities.md');

    const RULES = '.gitlab/duo/mr-review-instructions.yaml';
    let rules = null;
    let rulesFrom = '';
    const cwdOrigin = normalizeRepoUrl(await git(target.cwd, ['remote', 'get-url', 'origin']).catch(() => ''));
    if (cwdOrigin === normalizeRepoUrl(mr.projectPath)) {
      await git(target.cwd, ['fetch', '--quiet', 'origin', mr.target_branch]).catch(() => {});
      rules = await show(target.cwd, `origin/${mr.target_branch}`, RULES);
      if (rules) rulesFrom = `${mr.projectPath} → origin/${mr.target_branch}`;
    }
    if (!rules) {
      // сабмодуль или репозиторий без своих правил — правила основного проекта, как велит команда
      rules = await show(src, defRef, RULES);
      if (rules) rulesFrom = `hq/hq → ${defRef}`;
    }

    const dir = path.join(app.getPath('userData'), 'review-assets', `${r.id}__${mr.ref}`.replace(/[^\w.-]+/g, '_'));
    rmForce(dir);
    fs.mkdirSync(dir, { recursive: true });
    const ctxPath = path.join(dir, 'projects-and-responsibilities.md');
    const rulesPath = path.join(dir, 'mr-review-instructions.yaml');
    if (ctx) fs.writeFileSync(ctxPath, ctx);
    if (rules) fs.writeFileSync(rulesPath, rules);
    const fwd = (p) => p.replace(/\\/g, '/');

    const body = cmd.replace(/^---[\s\S]*?\n---\s*\n/, '').replace(/\$ARGUMENTS/g, mr.url);
    // повторный раунд: мои прежние нерешённые замечания — проверить, резолвить или дописать
    let recheck = '';
    let recheckCount = 0;
    let rounds = 0;
    if (mr.iid) {
      try {
        const st = await this.myReviewState(mr);
        recheckCount = st.open.length;
        rounds = st.rounds;
        recheck = prompts.recheckSection({ mr, threads: st.open, host: store.getSettings().gitlab.host });
      } catch (e) { this.log(r, { kind: 'error', text: `[${mr.ref}] не удалось загрузить прежние замечания: ${e.message}` }); }
    }
    // после двух моих раундов (у коллеги) новые замечания — мне на решение, а не сразу в GitLab
    const askMode = !r.self && rounds >= 2;
    // папка для worktree ревью из настроек; пусто — как велит /mr-review (.claude/worktrees в клоне)
    const worktree = reviewWorktreePath(store.getSettings().review?.worktreesDir, mr);
    if (worktree) fs.mkdirSync(path.dirname(worktree), { recursive: true });
    const prompt = [
      `Run the review procedure below. It is the /mr-review command taken from ${defRef}${sha ? ` (${sha})` : ''}, given inline so that it does not depend on the branch checked out in the local clone.`,
      'Use these files instead of the local copies the procedure names — never read those from the local working tree:',
      ctx ? `- step 4, project context: \`${fwd(ctxPath)}\`` : '- step 4: the project context file is not available — note that in the review and continue.',
      rules ? `- step 5, custom review rules (from ${rulesFrom}): \`${fwd(rulesPath)}\`` : '- step 5: no custom review rules file exists — note that in the review and continue.',
      '',
      mr.iid ? `Round numbering: this is review round ${rounds + 1} of THIS reviewer on this MR (ThreadWork counts only this reviewer's own "mr-review Summary" notes; other reviewers and bots do not count). If the Summary note mentions a round, write exactly "round ${rounds + 1}".` : '',
      recheck,
      prompts.reviewWorktreeSection(worktree),
      body,
    ].join('\n');
    return {
      prompt, dir, askMode, rounds, worktree,
      info: `команда и контекст: ${defRef}${sha ? ` ${sha}` : ''}; правила: ${rulesFrom || 'нет'}${recheckCount ? `; перепроверка прежних замечаний: ${recheckCount}` : ''}`
        + `${worktree ? `; worktree ревью: ${worktree}` : ''}`
        + `${askMode ? `; раунд ${rounds + 1} — новые замечания пришлю на решение, без публикации` : ''}`,
    };
  }

  /**
   * Исправить замечания ревьюеров по всем MR задачи и ответить в тредах GitLab.
   * Идёт в той же сессии Claude, что и разработка (рабочее место KEY@линия): по одной на каждую линию (hq/dev).
   * items: [{ mr: { key, ref, iid, projectId, projectPath, source_branch, target_branch, url }, threads: [...] }]
   */
  fixReview(key, summary, items) {
    const byLine = new Map();
    const skipped = [];
    const found = [];
    for (const it of items) {
      try { found.push({ it, repo: this.repoForMr(it.mr).repo }); } catch (e) { skipped.push(`${it.mr.ref}: ${e.message}`); }
    }
    // MR сабмодуля (fd.fiserv.client) идёт в тот же запуск, что и MR основного репозитория задачи
    const mainLine = found.filter((x) => !x.repo.submoduleOf).map((x) => lineForTarget(x.repo, x.it.mr.target_branch))[0];
    for (const { it, repo } of found) {
      const line = repo.submoduleOf ? (mainLine || this.lineFor(repo, it.mr)) : lineForTarget(repo, it.mr.target_branch);
      if (!byLine.has(line)) byLine.set(line, []);
      byLine.get(line).push({ ...it, repoName: repo.name, repo });
    }
    if (!byLine.size) throw new Error(skipped.join('\n') || 'Нет замечаний для исправления');
    return [...byLine.entries()].map(([line, list]) => {
      const n = list.reduce((s, x) => s + x.threads.length, 0);
      const r = this.ensureRun(key, line, summary);
      const cf = list.filter((x) => x.conflict).map((x) => x.mr.ref);
      const res = this.enqueue(r, { kind: 'reviewfix', items: list },
        `Исправь замечания ревьюеров (${n})${cf.length ? ` и конфликт (${cf.join(', ')})` : ''} в ${list.map((x) => x.mr.ref).join(', ')} и ответь в тредах GitLab`);
      if (skipped.length) this.log(r, { kind: 'error', text: `Пропущено: ${skipped.join('; ')}` });
      return res;
    });
  }

  /**
   * Моё решение по новым замечаниям раунда 3+: indices — какие публиковать (пусто — ни одного).
   * Продолжает ту же сессию ревью этого MR: публикует выбранное, Summary и merge gate.
   */
  decideFindings(id, ref, indices) {
    const r = this.runs.get(id);
    const ask = r?.findingAsks?.find((a) => a.ref === ref && a.state === 'ask');
    if (!ask) throw new Error('Вопрос по замечаниям не найден');
    if (!ask.sessionId) throw new Error('Сессия ревью не сохранилась — запусти ревью этого MR заново');
    const picked = (indices || []).filter((i) => ask.findings[i]);
    return this.enqueue(r, { kind: 'publish', ref, indices: picked },
      picked.length ? `Публикуем ${picked.length} из ${ask.findings.length} новых замечаний в ${ref}` : `Новые замечания в ${ref} не публикуем`);
  }

  /**
   * Подключить сессию Claude Code, начатую вне ThreadWork (терминал, приложение Claude, IDE):
   * отдельный запуск задачи с этой сессией и её папкой; история — в чат, дальше переписка идёт отсюда.
   */
  attachSession(sessionId, key, title) {
    if (!/^[A-Z][A-Z0-9]+-\d+$/.test(String(key || ''))) throw new Error('Укажи ключ задачи, например NHQ-1234');
    for (const x of this.runs.values()) if (x.sessionId === sessionId) throw new Error(`Эта сессия уже подключена: ${x.key}`);
    const ccsessions = require('./ccsessions.cjs');
    const file = ccsessions.fileOf(sessionId);
    const text = fs.readFileSync(file, 'utf8');
    const meta = sessionMeta(text);
    if (!meta.cwd || !isUnder(meta.cwd, ccsessions.workRoots(store.getSettings()))) throw new Error('Сессия не из папки рабочего проекта');
    const r = this.ensureRun(key, `cc-${sessionId.slice(0, 6)}`, title || meta.title || '');
    if (ACTIVE.includes(r.status) || r.status === 'queued') throw new Error('Этот запуск сейчас занят');
    r.imported = { sessionId, file, at: Date.now(), branch: meta.gitBranch };
    r.sessionId = sessionId;
    r.cwd = meta.cwd;
    r.dir = meta.cwd;
    r.status = 'done';
    r.log = sessionToLog(text, MAX_LOG - 1);
    // сведения о сессии до подключения: контекст, стоимость, время агента
    const st = sessionStats(text);
    if (st.context) r.context = { ...st.context, tag: '', at: Date.now() };
    r.costUsd = st.costUsd;
    r.agentMs = st.agentMs;
    r.imported.costBefore = st.costUsd;
    this.log(r, { kind: 'info', text: `Подключена сессия Claude Code ${sessionId} (${meta.cwd}${meta.gitBranch ? `, ветка ${meta.gitBranch}` : ''}). Дальше — пиши здесь; в старом окне её не продолжай.` });
    store.setState('runs', this.list());
    return this.summary(r);
  }

  /** Продолжить ту же сессию Claude с сообщением. */
  /**
   * Сообщение в сессию запуска. files — вложения из чата [{ name, data: Uint8Array }]: сохраняем в
   * %APPDATA%\ThreadWork\attachments\<запуск>\, агенту даём пути и доступ к папке (--add-dir).
   */
  continue(id, message, files = []) {
    const r = this.runs.get(id);
    if (!r) throw new Error('Запуск не найден');
    if (!r.sessionId) throw new Error('Нет сессии для продолжения — запустите разработку заново');
    const list = (files || []).filter((x) => x && x.data);
    if (!list.length) return this.enqueue(r, { kind: 'message', message }, message);
    if (ACTIVE.includes(r.status) || r.status === 'queued') throw new Error(`По ${r.key} (${r.line}) агент уже занят — дождитесь окончания или остановите`);
    if (list.length > MAX_ATTACH_COUNT) throw new Error(`Не больше ${MAX_ATTACH_COUNT} файлов за раз`);
    const big = list.find((x) => x.data.byteLength > MAX_ATTACH_BYTES);
    if (big) throw new Error(`Файл ${big.name} больше ${MAX_ATTACH_BYTES / 1024 / 1024} МБ`);
    const dir = attachDir(r);
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    const names = list.map((x) => safeFileName(x.name, 'file'));
    const saved = list.map((x, i) => {
      const p = path.join(dir, `${stamp}-${i + 1}-${names[i]}`);
      fs.writeFileSync(p, Buffer.from(x.data));
      return p;
    });
    const note = [String(message || '').trim(), ...names.map((n) => `📎 ${n}`)].filter(Boolean).join('\n');
    return this.enqueue(r, { kind: 'message', message: withAttachments(message, saved), addDirs: [dir] }, note);
  }

  repoForMr(mr) {
    const project = projectForIssue(store.getSettings().projects, mr.key);
    const repo = project?.repos.find((x) => x.gitlab === mr.projectPath) || this.submoduleRepo(project, mr.projectPath);
    if (!repo) throw new Error(`Репозиторий ${mr.projectPath} не описан в Настройки → Проекты (${mr.key.split('-')[0]}) и не найден среди сабмодулей описанных репозиториев`);
    return { project, repo };
  }

  /**
   * Репозиторий, которого нет в настройках, но он сабмодуль описанного (hq/clients/fd.fiserv.client в SalesCentral):
   * берём путь родителя — resolveRepoPath сам найдёт сабмодуль по .gitmodules. bases пустые: линию берём у задачи.
   */
  submoduleRepo(project, projectPath) {
    const target = normalizeRepoUrl(projectPath);
    for (const parent of project?.repos || []) {
      if (!parent.path) continue;
      let gm = '';
      try { gm = fs.readFileSync(path.join(parent.path, '.gitmodules'), 'utf8'); } catch { continue; }
      if (!submoduleProjects(gm, normalizeRepoUrl(parent.gitlab)).includes(target)) continue;
      return { name: projectPath.split('/').pop(), gitlab: projectPath, path: parent.path, bases: {}, testCommand: '', submoduleOf: parent.name };
    }
    return null;
  }

  /** Линия запуска для MR: по bases репозитория; у сабмодуля без bases — линия уже открытой разработки задачи. */
  lineFor(repo, mr) {
    if (repo.submoduleOf) {
      const run = [...this.runs.values()].filter((x) => x.key === mr.key && x.kind !== 'review')
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      if (run) return run.line;
    }
    return lineForTarget(repo, mr.target_branch);
  }

  pump() {
    // без лимита: все поставленные запуски стартуют сразу, параллельно
    const queued = [...this.runs.values()].filter((r) => r.status === 'queued').sort((a, b) => a.updatedAt - b.updatedAt);
    for (const r of queued) {
      this.execute(r).catch((e) => {
        r.status = 'failed';
        r.error = e.message;
        r.finishedAt = Date.now();
        this.log(r, { kind: 'error', text: e.message });
        this.emit('finished', this.summary(r));
        this.pump();
      });
    }
  }

  async execute(r) {
    const settings = store.getSettings();
    const job = r.pending;
    r.pending = null;
    r.status = 'preparing';
    r.startedAt = Date.now();
    r.jobKind = job.kind; // для учёта времени Claude по видам работы
    this.touch(r);
    const project = projectForIssue(settings.projects, r.key);
    // плану проект не обязателен: задачу без кода можно спланировать и без описанных репозиториев
    if (!project && r.line !== 'plan') throw new Error(`Проект ${r.key.split('-')[0]} не описан в Настройки → Проекты`);

    let prompt;
    let resume = !!r.sessionId;
    if (job.kind === 'task') {
      this.log(r, { kind: 'info', text: 'Загружаю задачу из Jira…' });
      const issue = await jira.getIssue(r.key);
      r.summary = issue.fields.summary;
      // старт разработки = задача «В работе» в Jira (из «Открыть» / «К выполнению»); ошибка не мешает разработке
      if (issue.fields.status?.statusCategory?.key === 'new' && !/review|merge|testing/i.test(issue.fields.status?.name || '')) {
        try {
          const t = await jira.moveToInProgress(r.key);
          this.log(r, { kind: 'info', text: t.moved ? `Jira: ${r.key} → «${t.to}»` : `Jira: перехода в «В работе» для ${r.key} нет — статус не менялся` });
        } catch (e) { this.log(r, { kind: 'error', text: `Jira: не удалось перевести в «В работе» — ${e.message}` }); }
      }
      const branch = branchName(project.branchTemplate, r.key, r.line);
      for (const name of job.repoNames) {
        const repo = project.repos.find((x) => x.name === name);
        if (repo) await this.ensureRepo(r, repo, { branch, base: repo.bases?.[r.line] || r.line, mode: 'task' });
      }
      // план: с кнопки он уже найден; запуск из анализа Open-задач берёт его, если есть
      let plan = job.plan || null;
      if (!plan) {
        const p = await this.findPlan(r.key, issue).catch(() => null);
        if (p?.ok) plan = { text: p.text, source: p.source };
      }
      if (plan) this.log(r, { kind: 'info', text: `План: ${plan.source === 'jira' ? 'комментарий ThreadWork в Jira' : 'из сессии плана'} — разведку и план Claude заново не составляет` });
      const skill = loadSkill();
      if (!skill) this.log(r, { kind: 'error', text: 'Skill threadwork-develop не найден — работаю по краткой инструкции' });
      const wiki = await this.wikiFor(settings);
      r.wikiDir = wiki?.dir || null; // папка вики открыта и продолжениям этой сессии (чат, замечания)
      if (wiki) this.log(r, { kind: 'info', text: `Вики: ${wiki.dir} — правила фреймворка и знания оттуда${wiki.email ? `; след задачи — коммит в main вики${wiki.push ? ' с пушем' : ' без пуша'}` : '; git user.email в вики не задан — только чтение'}` });
      prompt = prompts.taskPrompt({
        issue, line: r.line, repos: r.repos.filter((x) => job.repoNames.includes(x.name)), dev: settings.dev,
        skill, answers: job.answers, model: job.model, wiki, components: await this.componentsFor(r), plan,
      });
      resume = false; // новая разработка — новая сессия
    } else if (job.kind === 'conflict' || job.kind === 'threads') {
      const repo = job.repo || project.repos.find((x) => x.name === job.repoName);
      const ws = await this.ensureRepo(r, repo, { branch: job.mr.source_branch, base: job.mr.target_branch, mode: 'mr' });
      prompt = job.kind === 'conflict'
        ? prompts.conflictPrompt({ key: r.key, mr: job.mr, repo: ws, summary: r.summary })
        : prompts.threadsPrompt({ key: r.key, mr: job.mr, repo: ws, threads: job.threads, conflict: job.conflict, host: settings.gitlab.host, me: await gitlab.me().then((u) => u.username).catch(() => ''), components: await this.componentsFor(r) });
    } else if (job.kind === 'plan') {
      this.log(r, { kind: 'info', text: 'Загружаю задачу из Jira…' });
      const issue = await jira.getIssue(r.key);
      r.summary = issue.fields.summary;
      r.planRepos = await this.planWorkspace(r, project || {});
      const wiki = await this.wikiFor(settings);
      r.wikiDir = wiki?.dir || null;
      this.log(r, { kind: 'info', text: `План: только чтение${r.planRepos.length ? ` — код ${r.planRepos.map((x) => x.name).join(', ')}` : ', локальных клонов нет'}${wiki ? `, вики ${wiki.dir}` : ''}. В Jira план опубликует ThreadWork.` });
      prompt = prompts.planPrompt({ issue, repos: r.planRepos, wiki, extra: settings.dev.extraInstructions, start: TASK_PLAN_START, end: TASK_PLAN_END });
      resume = false;
    } else if (job.kind === 'review') {
      await this.executeReview(r, job, settings.dev);
      return;
    } else if (job.kind === 'publish') {
      await this.executePublish(r, job, settings.dev);
      return;
    } else if (job.kind === 'reviewfix') {
      const ws = [];
      for (const it of job.items) {
        const repo = it.repo || project.repos.find((x) => x.name === it.repoName);
        const entry = await this.ensureRepo(r, repo, { branch: it.mr.source_branch, base: it.mr.target_branch, mode: 'mr' });
        ws.push({ ...it, repo: repo.submoduleOf ? { ...entry, submoduleOf: repo.submoduleOf } : entry });
      }
      // мой логин — чтобы треды моего саморевью агент резолвил сам (ревьюер там я)
      const me = await gitlab.me().then((u) => u.username).catch(() => '');
      prompt = prompts.reviewFixPrompt({ key: r.key, items: ws, host: settings.gitlab.host, me, components: await this.componentsFor(r) });
      // resume остаётся: та же сессия, что и разработка, если она была
    } else {
      prompt = job.message;
    }
    // конфликт — новая короткая сессия на своей модели (по умолчанию Sonnet, усилие medium):
    // продолжение сессии разработки тянуло бы весь её контекст на Opus и стоило в разы дороже
    // вложения из чата лежат вне рабочей папки — открываем агенту доступ к ним
    let spawnOpts = job.addDirs?.length ? { addDirs: job.addDirs } : {};
    let devSession = null;
    // план и ответы в его чате — та же сессия; инструменты чтения добавляются к разрешениям пользователя
    if (r.line === 'plan') {
      spawnOpts = { ...spawnOpts, allowedTools: PLAN_TOOLS, addDirs: [...(spawnOpts.addDirs || []), ...(r.planRepos || []).map((x) => x.path)] };
    }
    // чат ревью (например, после «Нет» на апрув) — инструменты ревью добавляются к разрешениям пользователя
    if (r.line === 'review') spawnOpts = { ...spawnOpts, allowedTools: REVIEW_TOOLS };
    if (job.kind === 'conflict') {
      const d = settings.dev;
      spawnOpts = { model: d.conflictModel ?? 'sonnet', effort: d.conflictEffort ?? 'medium' };
      devSession = r.sessionId;
      resume = false;
      this.log(r, { kind: 'info', text: `Конфликт — новая сессия: модель ${spawnOpts.model || 'по умолчанию Claude Code'}, усилие ${spawnOpts.effort || 'по умолчанию'}` });
    }
    const out = await this.spawnClaude(r, prompt, settings.dev, resume, spawnOpts);
    await this.finish(r, statusOf(out), out.errBuf);
    // после конфликта чат снова продолжает сессию разработки (если агент не ждёт ответа по конфликту)
    if (devSession && !r.needsAnswer) {
      r.sessionId = devSession;
      r.context = null;
      this.log(r, { kind: 'info', text: 'Дальше чат продолжает сессию разработки' });
      this.touch(r);
    }
  }

  async executeReview(r, job, dev) {
    let failed = 0;
    let stopped = false;
    let lastErr = '';
    r.reviewResults = [];
    r.reviewModes = []; // раунд и режим публикации по каждому MR — для шапки запуска
    r.context = null;
    r.approvalAsks = [];
    r.findingAsks = [];
    r.reviewSessions = []; // { ref, sessionId, cwd } — чтобы чат мог продолжить ревью любого MR
    r.chatRef = null;
    const done = (mr, status, text) => {
      const item = { ref: mr.ref, url: mr.url, status, text: String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300) };
      r.reviewResults.push(item);
      this.emit('reviewDone', { run: this.summary(r), ...item, total: job.mrs.length, index: r.reviewResults.length });
    };
    // 1) Подготовка по очереди: fetch, клоны и файлы ревью — одновременные git fetch в одном клоне упираются в .lock
    const prepared = [];
    for (const mr of job.mrs) {
      if (r.stopRequested) break;
      try {
        const target = await this.reviewTarget(r, mr);
        this.log(r, { kind: 'info', text: `[${mr.ref}] ${target.how}` });
        try {
          const assets = await this.reviewAssets(r, mr, target);
          this.log(r, { kind: 'info', text: `[${mr.ref}] ${assets.info}` });
          prepared.push({ mr, target, assets });
          r.reviewModes.push({ ref: mr.ref, round: assets.rounds + 1, askMode: assets.askMode, self: !!r.self });
        } catch (e) {
          if (target.cleanup) { try { target.cleanup(); } catch { /* ignore */ } }
          throw e;
        }
      } catch (e) {
        this.log(r, { kind: 'error', text: `[${mr.ref}] не удалось подготовить ревью — ${e.message}` });
        failed++;
        lastErr = e.message;
        done(mr, 'failed', `не удалось подготовить ревью: ${e.message}`);
      }
    }

    // 2) Все агенты разом, у каждого свой worktree mr-review-<iid>; уборка — по завершении каждого
    if (!r.stopRequested && prepared.length) {
      this.log(r, { kind: 'info', text: `Запускаю ${prepared.length} ревью параллельно` });
      const timeSink = []; // время процессов ревью — в Tempo по часам, а не суммой параллельных
      const batchStart = Date.now();
      const outs = await Promise.all(prepared.map(async ({ mr, target, assets }) => {
        let out;
        const track = {}; // id сессии этого MR — чтобы продолжить её после моего решения по замечаниям
        let pending = null;
        try {
          out = await this.spawnClaude(r, assets.prompt, dev, false, {
            // своя модель ревью; пусто — модель по умолчанию из настроек Claude Code (не общее поле «Модель» разработки)
            cwd: target.cwd, appendSystemPrompt: assets.askMode ? REVIEW_ASK_SYSTEM_PROMPT : r.self ? REVIEW_SELF_SYSTEM_PROMPT : REVIEW_SYSTEM_PROMPT,
            allowedTools: REVIEW_TOOLS, model: job.model || '', effort: r.effort || '',
            addDirs: [assets.dir, ...(assets.worktree ? [path.dirname(assets.worktree)] : [])], tag: mr.ref, track, timeSink,
          });
          // раунд 3+: агент вернул новые замечания, не публикуя их → мне на решение
          if (assets.askMode && statusOf(out) === 'done') {
            const findings = parseFindings(out.result?.text);
            if (findings?.length) {
              pending = {
                ref: mr.ref, url: mr.url, projectPath: mr.projectPath, iid: mr.iid, round: assets.rounds + 1,
                findings, sessionId: track.sessionId, cwd: target.cwd, worktree: assets.worktree || '', model: job.model || '', state: 'ask',
                cleanupDir: target.cleanup ? target.cwd : null,
              };
              r.findingAsks.push(pending);
              this.log(r, { kind: 'info', text: `[${mr.ref}] новых замечаний: ${findings.length} — жду твоего решения, в GitLab ничего не публиковала` });
            }
          }
        } catch (e) {
          out = { code: 1, errBuf: e.message };
          this.log(r, { kind: 'error', text: `[${mr.ref}] ${e.message}` });
        } finally {
          try { rmForce(assets.dir); } catch { /* не критично */ }
          // временный клон оставляем, пока ждём решения по замечаниям — сессия живёт в нём
          // временный клон тоже оставляем после ревью своего MR
          if (target.cleanup && !pending && !r.self) {
            try { target.cleanup(); this.log(r, { kind: 'info', text: `[${mr.ref}] временный клон удалён` }); }
            catch (e) { this.log(r, { kind: 'error', text: `[${mr.ref}] не удалось удалить временный клон — ${e.message}` }); }
          }
        }
        const st = statusOf(out);
        if (track.sessionId) r.reviewSessions.push({ ref: mr.ref, sessionId: track.sessionId, cwd: target.cwd });
        // ревью коллеги прошло, блокирующих замечаний нет, апрува нет → спросить, ставить ли апрув.
        // Есть critical/major (открытый тред, Summary или отчёт агента) — апрув не предлагаем и показываем почему.
        // (если новые замечания ждут моего решения — про апрув пока не спрашиваем)
        if (st === 'done' && !r.self && mr.iid && !pending) {
          try {
            const s = await this.myReviewState(mr, out.result?.text);
            if (s.reasons.length) {
              r.approvalAsks.push({ ref: mr.ref, url: mr.url, projectPath: mr.projectPath, iid: mr.iid, state: 'blocked', reasons: s.reasons });
              this.log(r, { kind: 'info', text: `[${mr.ref}] апрув не предлагаю: ${s.reasons.join('; ')}` });
            } else if (!s.approvedByMe) {
              r.approvalAsks.push({ ref: mr.ref, url: mr.url, projectPath: mr.projectPath, iid: mr.iid, state: 'ask' });
              this.log(r, { kind: 'info', text: `[${mr.ref}] блокирующих замечаний нет — спрашиваю про апрув` });
            }
          } catch (e) { this.log(r, { kind: 'error', text: `[${mr.ref}] не удалось проверить замечания после ревью: ${e.message}` }); }
        }
        if (st !== 'stopped') done(mr, st, out.result?.text || out.errBuf);
        return { st, out };
      }));
      try {
        const w = wallClockTime(timeSink);
        r.agentMs = (r.agentMs || 0) + w.wallMs;
        timelog.addAll(r.key, w.acc, batchStart);
      } catch { /* учёт времени не мешает работе */ }
      for (const { st, out } of outs) {
        if (st === 'stopped') stopped = true;
        else if (st === 'failed') { failed++; lastErr = out.errBuf; }
      }
    } else for (const { target, assets } of prepared) {
      try { rmForce(assets.dir); } catch { /* ignore */ }
      if (target.cleanup) { try { target.cleanup(); } catch { /* ignore */ } }
    }
    if (r.stopRequested) stopped = true;
    // у параллельных ревью сессий несколько: чат продолжает сессию одного MR — сначала того, где апрув не предложен
    // или ждёт решения; другой MR выбирается кнопкой над полем ввода (временный клон пересоздадим при продолжении)
    if (prepared.length > 1) {
      const first = r.approvalAsks.find((a) => a.state === 'blocked') || r.approvalAsks.find((a) => a.state === 'ask');
      const pick = [first?.ref, ...r.reviewSessions.map((x) => x.ref)].find((ref) => ref && r.reviewSessions.some((x) => x.ref === ref));
      if (!pick || !this.pickReviewSession(r, pick)) { r.sessionId = null; r.cwd = null; }
    }
    await this.finish(r, stopped ? 'stopped' : failed ? 'failed' : 'done', lastErr);
  }

  /** Продолжить сессию ревью MR с моим решением по новым замечаниям, затем предложить апрув, если открытых не осталось. */
  async executePublish(r, job, dev) {
    const ask = r.findingAsks.find((a) => a.ref === job.ref);
    const list = job.indices.map((i) => `#${i + 1} [${ask.findings[i].severity}] ${ask.findings[i].title}`).join('; ');
    const message = job.indices.length
      ? `Решение человека по новым замечаниям: опубликуй ТОЛЬКО эти — ${list} — ровно с теми текстами и привязкой к строкам, что подготовлены на шагах 10–11. Остальные новые замечания не публикуй. Затем шаг 12: Summary с учётом опубликованного, перезапуск merge gate; worktree ревью НЕ удаляй. Коротко отчитайся по-русски.`
      : 'Решение человека: новые замечания НЕ публикуй ни одного. Выполни шаг 12: Summary (новых замечаний к публикации нет), перезапуск merge gate; worktree ревью НЕ удаляй. Коротко отчитайся по-русски.';
    r.sessionId = ask.sessionId;
    const out = await this.spawnClaude(r, message, dev, true, {
      cwd: ask.cwd, allowedTools: REVIEW_TOOLS, model: ask.model || '', effort: r.effort || '', tag: ask.ref,
      addDirs: ask.worktree ? [path.dirname(ask.worktree)] : [],
      appendSystemPrompt: 'This is a non-interactive run started from the ThreadWork desktop app; nobody will answer questions. Follow the human decision in the message exactly. Never switch the branch of the main working tree.',
    });
    const st = statusOf(out);
    if (st === 'done') {
      ask.state = job.indices.length ? 'published' : 'skipped';
      if (ask.cleanupDir) { try { rmForce(ask.cleanupDir); this.log(r, { kind: 'info', text: `[${ask.ref}] временный клон удалён` }); } catch { /* не критично */ } }
      // открытых моих замечаний не осталось и апрува нет → спросить про апрув
      try {
        const s = await this.myReviewState(ask, out.result?.text);
        r.approvalAsks = r.approvalAsks.filter((a) => a.ref !== ask.ref || a.state !== 'blocked');
        if (s.reasons.length) {
          r.approvalAsks.push({ ref: ask.ref, url: ask.url, projectPath: ask.projectPath, iid: ask.iid, state: 'blocked', reasons: s.reasons });
          this.log(r, { kind: 'info', text: `[${ask.ref}] апрув не предлагаю: ${s.reasons.join('; ')}` });
        } else if (!s.approvedByMe && !r.approvalAsks.some((a) => a.ref === ask.ref)) {
          r.approvalAsks.push({ ref: ask.ref, url: ask.url, projectPath: ask.projectPath, iid: ask.iid, state: 'ask' });
        }
      } catch { /* не критично */ }
    }
    await this.finish(r, st, out.errBuf);
  }

  async finish(r, status, errBuf) {
    r.finishedAt = Date.now();
    r.status = status;
    r.stopRequested = false;
    // вопросы агента к человеку («QUESTION: …» в итоговом отчёте) → ждём ответа, уведомление и значок
    r.questions = status === 'done' && r.line !== 'review' ? parseQuestions(r.report) : [];
    r.needsAnswer = r.questions.length > 0;
    if (status === 'failed' && errBuf?.trim()) {
      r.error = errBuf.trim().slice(-800);
      this.log(r, { kind: 'error', text: r.error });
    }
    // истёк вход Claude Code: в чате — кнопка «Войти в Claude» вместо непонятной ошибки 401
    r.authError = status === 'failed' && isAuthError([r.report, errBuf, ...(r.reviewResults || []).map((x) => x.text)].join('\n'));
    if (r.authError) this.log(r, { kind: 'error', text: 'Claude Code: истёк вход. Нажми «Войти в Claude», войди в браузере и повтори запуск.' });
    if (status === 'done' && r.line === 'plan') await this.handlePlan(r);
    await this.collectGitInfo(r).catch(() => {});
    // MR создан или поправлен (ветка запушена) → у задачи в Jira обязательно должны быть компоненты
    if (status === 'done' && r.line !== 'review' && r.repos.some((x) => x.git?.commits > 0 && x.git.unpushed === 0)) {
      await this.ensureComponents(r);
    }
    this.log(r, { kind: 'info', text: `Завершено: ${r.status}` });
    this.emit('finished', this.summary(r));
    this.pump();
  }

  /** Вики hq-llm-wiki для разработки: { dir, email, push } или null (выключена в настройках или папки нет). */
  async wikiFor(settings) {
    const w = settings.wiki || {};
    if (w.enabled === false) return null;
    const dir = resolveWikiDir({ configured: w.path, reposDir: settings.review?.reposDir, exists: fs.existsSync });
    if (!dir) return null;
    // ключ личных файлов вики (tasks_<email>.md) — git user.email в нижнем регистре, как велит WIKI.md
    const email = (await git(dir, ['config', 'user.email']).catch(() => '')).trim().toLowerCase();
    return { dir, email, push: !!w.push };
  }

  /** Создать (или переиспользовать) worktree репозитория внутри папки задачи. */
  /**
   * Локальный git-клон репозитория из настроек. Если по пути лежит другой репозиторий (например, у hq.tests
   * указан весь SalesCentral), ищем нужный среди его сабмодулей по .gitmodules (master/hq.tests).
   */
  async resolveRepoPath(repo) {
    if (!repo.path || !fs.existsSync(repo.path)) throw new Error(`Не найден локальный клон ${repo.gitlab}: укажите путь в Настройки → Проекты`);
    const target = normalizeRepoUrl(repo.gitlab);
    const origin = normalizeRepoUrl(await git(repo.path, ['remote', 'get-url', 'origin']).catch(() => ''));
    if (!target || origin === target) return repo.path;
    let gm = '';
    try { gm = fs.readFileSync(path.join(repo.path, '.gitmodules'), 'utf8'); } catch { /* нет сабмодулей */ }
    for (const block of gm.split(/\n(?=\[submodule)/)) {
      const p = (block.match(/^\s*path\s*=\s*(.+)$/m) || [])[1];
      const u = (block.match(/^\s*url\s*=\s*(.+)$/m) || [])[1];
      if (!p || !u || submoduleProjects(`url = ${u}`, origin)[0] !== target) continue;
      const sub = path.join(repo.path, p.trim());
      if (fs.existsSync(path.join(sub, '.git'))) return sub;
      throw new Error(`${repo.gitlab} — сабмодуль ${p.trim()} в ${repo.path}, но он не инициализирован (git submodule update --init ${p.trim()})`);
    }
    throw new Error(`По пути ${repo.path} лежит ${origin || 'не git-репозиторий'}, а не ${repo.gitlab}: поправьте путь в Настройки → Проекты`);
  }

  /** worktree внутри клона не должен быть виден в git status клона: если .claude/worktrees не в .gitignore — пишем в локальный info/exclude. */
  async ignoreClaudeWorktrees(repoPath) {
    if (await gitOk(repoPath, ['check-ignore', '-q', '.claude/worktrees/x'])) return;
    try {
      let file = (await git(repoPath, ['rev-parse', '--git-path', 'info/exclude'])).trim();
      if (!path.isAbsolute(file)) file = path.join(repoPath, file);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      fs.writeFileSync(file, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}/.claude/worktrees/\n`);
    } catch { /* не критично: worktree просто будет виден как неотслеживаемая папка */ }
  }

  async ensureRepo(r, repo, { branch, base, mode }) {
    // у подключённой сессии r.dir — её папка (чужой worktree): свои worktree кладём в обычную папку ThreadWork
    const root = r.imported ? path.join(store.getSettings().dev.worktreesDir, `${r.key}-${r.line}`) : r.dir;
    const known = r.repos.find((x) => x.name === repo.name);
    if (known && known.branch === branch && fs.existsSync(path.join(known.worktree, '.git'))) {
      known.base = base || known.base;
      return known;
    }
    const repoPath = await this.resolveRepoPath(repo);
    // где worktree: подпапка папки задачи или внутри клона (Настройки → «worktree разработки внутри клона»)
    const wt = path.normalize(devWorktreePath({
      inClone: !!store.getSettings().dev.worktreesInClone, root, repoPath, repoName: repo.name, key: r.key, line: r.line,
    }));
    // ветка уже открыта в другом worktree этого репозитория (Claude Code, прошлый запуск) — работаем там, а не падаем
    const existing = await worktreeOf(repoPath, branch);
    if (existing && path.resolve(existing) !== path.resolve(wt)) {
      const entry = { name: repo.name, gitlab: repo.gitlab, repoPath, worktree: existing, branch, base, testCommand: repo.testCommand, shared: true };
      r.repos = r.repos.filter((x) => x.name !== repo.name).concat(entry);
      this.log(r, { kind: 'info', text: `${repo.name}: ветка ${branch} уже открыта в ${existing} — работаю там (этот worktree ThreadWork не удаляет)` });
      await git(existing, ['fetch', 'origin', base]).catch(() => {});
      if (!r.imported) fs.mkdirSync(root, { recursive: true }); // рабочая папка запуска (cwd Claude) должна существовать
      return entry;
    }
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    if (store.getSettings().dev.worktreesInClone) await this.ignoreClaudeWorktrees(repoPath);
    this.log(r, { kind: 'info', text: `${repo.name}: git fetch${repoPath !== repo.path ? ` (${repoPath})` : ''}` });
    await git(repoPath, ['fetch', 'origin', base]);

    const hasLocal = await gitOk(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    const hasRemote = hasLocal ? false : await gitOk(repoPath, ['ls-remote', '--exit-code', '--heads', 'origin', branch]);
    try {
      if (fs.existsSync(path.join(wt, '.git'))) {
        // папка осталась от прошлого запуска
      } else if (hasLocal) {
        await git(repoPath, ['worktree', 'add', wt, branch]);
      } else if (hasRemote) {
        await git(repoPath, ['fetch', 'origin', branch]);
        await git(repoPath, ['worktree', 'add', '-b', branch, wt, `origin/${branch}`]);
      } else if (mode === 'mr') {
        throw new Error(`Ветка ${branch} не найдена ни локально, ни на origin`);
      } else {
        await git(repoPath, ['worktree', 'add', '-b', branch, wt, `origin/${base}`]);
      }
    } catch (e) {
      if (/already checked out|is already used by worktree/.test(e.message)) {
        throw new Error(`Ветка ${branch} уже открыта в другом месте (${repoPath}?). Переключите там ветку или удалите старый worktree. ${e.message}`);
      }
      throw e;
    }
    const entry = { name: repo.name, gitlab: repo.gitlab, repoPath, worktree: wt, branch, base, testCommand: repo.testCommand };
    r.repos = r.repos.filter((x) => x.name !== repo.name).concat(entry);
    this.log(r, { kind: 'info', text: `${repo.name}: worktree ${wt} на ветке ${branch} (база origin/${base})` });
    return entry;
  }

  /** Один процесс Claude. Возвращает { result, code, errBuf, stopped }; статус запуска выставляет вызывающий. */
  spawnClaude(r, prompt, dev, resume, opts = {}) {
    // режим разрешений: пусто — как в Claude Code пользователя (defaultMode из ~/.claude/settings.json);
    // permissions.allow оттуда Claude подхватывает сам — агенту разрешено всё то же, что пользователю
    const mode = opts.permissionMode ?? dev.permissionMode ?? '';
    const args = ['-p', '--output-format', 'stream-json', '--verbose', ...permissionArgs(mode)];
    // разработке (не ревью) добавляем сборку и тесты .NET из skill — даже если в настройках сохранён старый список
    const tools = [...new Set(String(opts.allowedTools ?? `${dev.allowedTools || ''} ${DEV_EXTRA_TOOLS}`).split(/[\s,]+/).filter(Boolean))];
    if (tools.length) args.push('--allowedTools', tools.join(','));
    // модель: явная (ревью) → выбранная анализом для этой задачи (и все продолжения её сессии) → общая из настроек
    const model = opts.model ?? (r.model || dev.model);
    if (model) args.push('--model', model);
    // усилие: явное (ревью) → из настроек разработки → по умолчанию Claude Code (~/.claude/settings.json)
    const effort = opts.effort ?? (r.effort || dev.effort || '');
    if (effort) args.push('--effort', effort);
    // к разработчику агент обращается всегда нейтрально, без рода
    const sys = [opts.appendSystemPrompt, NEUTRAL_NOTE].filter(Boolean).join(' ');
    if (sys) args.push('--append-system-prompt', sys);
    const cwd = opts.cwd || r.cwd || r.dir;
    // worktree вне рабочей папки (внутри клона или ветка уже была открыта в другом месте) — открываем агенту доступ
    const outside = (r.repos || []).map((x) => x.worktree).filter((w) => w && !isUnder(w, [cwd]));
    // вики (hq-llm-wiki) — всем сессиям разработки этой задачи; ревью её не получает (у него свои addDirs и cwd)
    const wiki = r.line !== 'review' && r.wikiDir && fs.existsSync(r.wikiDir) ? [r.wikiDir] : [];
    for (const d of new Set([...(opts.addDirs || []), ...outside, ...wiki])) args.push('--add-dir', d);
    if (resume && r.sessionId) args.push('--resume', r.sessionId);
    // сессии Claude ищутся по пути папки: если временный клон ревью уже удалён, пустая папка с тем же путём позволит продолжить
    if (resume && r.sessionId && cwd && !fs.existsSync(cwd)) { try { fs.mkdirSync(cwd, { recursive: true }); } catch { /* ignore */ } }
    if (!resume && !opts.tag) r.context = null; // новая сессия — контекст с нуля
    if (!opts.tag || !r.agents) r.agents = { running: {}, finished: 0 };
    r.cwd = cwd; // для продолжения сессии и терминала: сессии Claude привязаны к папке
    this.log(r, { kind: 'info', text: `Claude Code ${resume ? 'продолжает сессию' : 'стартует'} (${mode || 'режим разрешений как в Claude Code'})` });

    return new Promise((resolve) => {
      const child = isWin
        ? spawn([quoteCmdArg(dev.claudePath || 'claude'), ...args.map(quoteCmdArg)].join(' '), { cwd, shell: true, windowsHide: true })
        : spawn(dev.claudePath || 'claude', args, { cwd });
      // у одного запуска может быть несколько процессов (параллельное ревью)
      if (!this.procs.has(r.id)) this.procs.set(r.id, new Set());
      this.procs.get(r.id).add(child);
      r.procCount = this.procs.get(r.id).size; // сколько процессов Claude идёт (параллельное ревью — по одному на MR)
      const tag = opts.tag ? `[${opts.tag}] ` : '';
      r.status = 'running';
      const started = Date.now();
      // честный учёт времени Claude: ревью → Code review; разработка → Development,
      // команды с тестами → Testing, новая задача до первой правки файла → Research
      const isReview = r.line === 'review' || ['review', 'publish'].includes(r.jobKind);
      // план задачи — целиком исследование (Research)
      const clock = createActivityClock(isReview ? 'review' : r.line === 'plan' ? 'research' : 'development',
        { researchFirst: !isReview && r.jobKind === 'task', splitTesting: !isReview && r.line !== 'plan' }, started);
      this.touch(r);

      let buf = '';
      let result = null;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          try {
            const ev = JSON.parse(line);
            clock.onEvent(ev);
            // заполнение контекста — одной сессии (у параллельного ревью их несколько: считаем первую)
            if (!tag || !r.context?.tag || r.context.tag === tag) {
              r.context = { ...updateContext(r.context, ev), tag, at: Date.now() };
              if (!r.context.effort && r.context.model) r.context.effort = effort || effortFor(ccSettings(), r.context.model, process.env);
            }
            // агенты сессии (субагенты Claude): кто сейчас работает и сколько уже закончили
            const ag = updateAgents(r.agents, ev);
            if (ag.finished !== (r.agents?.finished || 0) || Object.keys(ag.running).length !== Object.keys(r.agents?.running || {}).length || ev.parent_tool_use_id) { r.agents = ag; this.touch(r); } else r.agents = ag;
          } catch { /* не JSON */ }
          for (const e of parseStreamLine(line)) {
            if (e.kind === 'init') { r.sessionId = e.sessionId; if (opts.track) opts.track.sessionId = e.sessionId; }
            if (e.kind === 'result' && e.sessionId && opts.track) opts.track.sessionId = e.sessionId;
            if (e.kind === 'result') {
              result = e;
              r.costUsd = (r.costUsd || 0) + (e.costUsd || 0);
              if (e.sessionId) r.sessionId = e.sessionId;
              r.report = e.text;
            }
            this.log(r, tag ? { ...e, text: tag + e.text } : e);
          }
        }
      });
      let errBuf = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { errBuf = (errBuf + d).slice(-4000); });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);

      child.on('close', (code) => {
        const set = this.procs.get(r.id);
        if (set) { set.delete(child); if (!set.size) this.procs.delete(r.id); }
        r.procCount = this.procs.get(r.id)?.size || 0;
        // параллельные процессы одного запуска (ревью нескольких MR) — время по часам считает вызывающий
        if (!opts.timeSink) r.agentMs = (r.agentMs || 0) + (Date.now() - started);
        // процесс Claude закончился — его агенты больше не работают
        if (r.agents && !(this.procs.get(r.id)?.size)) r.agents = { running: {}, finished: r.agents.finished || 0 };
        // фактическое усилие — из файла сессии Claude Code (там оно записано у каждого ответа)
        try {
          const sid = opts.track?.sessionId || r.sessionId;
          const file = sid && require('./ccsessions.cjs').fileOf(sid);
          const eff = file && lastEffort(fs.readFileSync(file, 'utf8').slice(-400000));
          if (eff && r.context && (!tag || r.context.tag === tag)) r.context.effort = eff;
        } catch { /* показ усилия не мешает работе */ }
        try {
          if (opts.timeSink) opts.timeSink.push({ acc: clock.finish(), start: started, end: Date.now() });
          else timelog.addAll(r.key, clock.finish(), started);
        } catch { /* учёт времени не мешает работе */ }
        resolve({ result, code, errBuf, stopped: !!r.stopRequested });
      });
    });
  }

  async collectGitInfo(r) {
    for (const repo of r.repos) {
      if (!fs.existsSync(repo.worktree)) continue;
      const base = `origin/${repo.base}`;
      const [ahead, stat, dirty] = await Promise.all([
        git(repo.worktree, ['rev-list', '--count', `${base}..HEAD`]).catch(() => '0'),
        git(repo.worktree, ['diff', '--shortstat', `${base}...HEAD`]).catch(() => ''),
        git(repo.worktree, ['status', '--porcelain']).catch(() => ''),
      ]);
      const unpushed = await git(repo.worktree, ['rev-list', '--count', '@{u}..HEAD']).catch(() => ahead);
      const lines = dirty.split('\n').filter(Boolean);
      // Неотслеживаемые файлы (??) — сборочные хвосты агента, push они не мешают
      repo.git = {
        commits: Number(ahead) || 0, unpushed: Number(unpushed) || 0, stat,
        uncommitted: lines.filter((l) => !l.startsWith('??')).length,
        untracked: lines.filter((l) => l.startsWith('??')).length,
      };
    }
    this.touch(r);
  }

  /** Компоненты проекта Jira задачи — для промпта агента; ошибка не мешает запуску. */
  async componentsFor(r) {
    try { return await jira.projectComponents(r.key.split('-')[0]); }
    catch (e) { this.log(r, { kind: 'error', text: `Jira: не удалось загрузить компоненты проекта — ${e.message}` }); return []; }
  }

  /** Изменённые файлы веток запуска (repo/путь) — для подбора компонентов, если агент их не назвал. */
  async changedFiles(r) {
    const files = [];
    for (const repo of r.repos) {
      if (!fs.existsSync(repo.worktree)) continue;
      const out = await git(repo.worktree, ['diff', '--name-only', `origin/${repo.base}...HEAD`]).catch(() => '');
      for (const f of out.split('\n').map((x) => x.trim()).filter(Boolean)) files.push(`${repo.name}/${f}`);
    }
    return files.slice(0, 300);
  }

  /**
   * MR создан/поправлен → в задаче Jira должны быть компоненты. Пишет приложение, не агент:
   * имена из строки COMPONENTS: отчёта агента, иначе (если у задачи компонентов нет) — подбор дешёвой моделью по файлам.
   * Только добавляет; «No deploy» снимается, когда появляется настоящий компонент. Возвращает строку для лога или null.
   */
  async ensureComponents(r) {
    if (r.line === 'review' || !r.key) return null;
    try {
      const available = await jira.projectComponents(r.key.split('-')[0]);
      if (!available.length) return null;
      const names = available.map((c) => c.name);
      const issue = await jira.getIssue(r.key);
      const current = (issue.fields.components || []).map((c) => c.name);
      let picked = parseComponents(r.report, names) || [];
      let how = 'по отчёту агента';
      if (!picked.length) {
        if (current.length) return null; // агент не назвал, а в задаче они уже есть — не трогаем
        const files = await this.changedFiles(r);
        if (files.length) {
          const res = await summarizer.runClaude(prompts.componentsPickPrompt({ key: r.key, summary: r.summary, files, components: available }), store.getSettings().dev.summaryModel || 'haiku');
          picked = parseComponents(res.text, names) || [];
          how = 'подобраны по изменённым файлам';
        }
      }
      const plan = planComponents(current, picked);
      if (!plan.add.length && !plan.remove.length) {
        if (current.length) return null;
        const text = `Jira: не удалось определить компоненты ${r.key} — поставь их в задаче вручную`;
        this.log(r, { kind: 'error', text });
        return text;
      }
      await jira.updateComponents(r.key, plan.add, plan.remove);
      const text = `Jira: компоненты ${r.key} — добавлены ${plan.add.join(', ') || '—'}${plan.remove.length ? `, снято ${plan.remove.join(', ')}` : ''} (${how})`;
      this.log(r, { kind: 'info', text });
      return text;
    } catch (e) {
      const text = `Jira: не удалось поставить компоненты ${r.key} — ${e.message}`;
      this.log(r, { kind: 'error', text });
      return text;
    }
  }

  /** Смерженный MR, в который уже вошёл HEAD ветки repo, или null (ошибка GitLab — null: push не блокируем). */
  async mergedMrOf(repo) {
    try {
      const head = (await git(repo.worktree, ['rev-parse', 'HEAD'])).trim();
      const base = `projects/${encodeURIComponent(repo.gitlab)}/merge_requests`;
      const list = await gitlab.api(`${base}?state=merged&source_branch=${encodeURIComponent(repo.branch)}&per_page=20`);
      const merged = [];
      for (const m of list || []) {
        const commits = m.sha === head ? [] : await gitlab.api(`${base}/${m.iid}/commits?per_page=100`).catch(() => []);
        merged.push({ iid: m.iid, sha: m.sha, web_url: m.web_url, commits: (commits || []).map((c) => c.id) });
      }
      return mergedMrFor(head, merged);
    } catch { return null; }
  }

  /** Push веток с новыми коммитами и draft MR там, где его ещё нет. Только по кнопке пользователя. */
  async pushAndMr(id) {
    const r = this.runs.get(id);
    if (!r) throw new Error('Запуск не найден');
    if (ACTIVE.includes(r.status)) throw new Error('Агент ещё работает');
    await this.collectGitInfo(r);
    const results = [];
    // сабмодули (hq.tests) — раньше родителя (hq), чтобы указатель в MR сразу был на существующий коммит
    const gitmodules = {};
    for (const x of r.repos) { try { gitmodules[x.name] = fs.readFileSync(path.join(x.worktree, '.gitmodules'), 'utf8'); } catch { /* нет сабмодулей */ } }
    for (const repo of pushOrder(r.repos, gitmodules)) {
      if (!repo.git?.commits && !repo.git?.unpushed) { results.push(`${repo.name}: нет коммитов — пропущен`); continue; }
      if (repo.git.uncommitted) { results.push(`${repo.name}: есть незакоммиченные изменения — пропущен`); continue; }
      // ветка уже смержена (squash + удаление ветки): push создал бы её заново и дубль draft MR с теми же коммитами
      const merged = await this.mergedMrOf(repo);
      if (merged) { results.push(`${repo.name}: ветка уже смержена в ${merged.web_url} — новых коммитов нет, пропущен`); continue; }
      await git(repo.worktree, ['push', '-u', 'origin', repo.branch]);
      const existing = await gitlab.api(`projects/${encodeURIComponent(repo.gitlab)}/merge_requests?state=opened&source_branch=${encodeURIComponent(repo.branch)}`);
      if (existing.length) {
        results.push(`${repo.name}: запушено, MR уже есть — ${existing[0].web_url}`);
        continue;
      }
      const title = `${r.key} ${r.summary || ''}`.trim();
      const description = `${r.report || ''}\n\n_Подготовлено с помощью Claude Code через ThreadWork._`.trim();
      const out = await run('glab', ['mr', 'create', '--draft', '--source-branch', repo.branch, '--target-branch', repo.base,
        '--title', title, '--description', description, '--yes'], repo.worktree);
      const url = (out.match(/https?:\/\/\S+/) || [out])[0];
      results.push(`${repo.name}: запушено, создан draft MR ${url}`);
    }
    for (const t of results) this.log(r, { kind: 'info', text: t });
    await this.collectGitInfo(r);
    if (results.some((t) => t.includes('запушено'))) {
      const c = await this.ensureComponents(r);
      if (c) results.push(c);
    }
    return results;
  }

  stop(id) {
    const r = this.runs.get(id);
    if (!r) return;
    if (r.status === 'queued') {
      r.status = 'stopped';
      r.pending = null;
      this.touch(r);
      return;
    }
    if (!ACTIVE.includes(r.status)) return;
    r.stopRequested = true; // и для подготовки ревью, если процессы ещё не запущены
    for (const child of this.procs.get(id) || []) {
      if (isWin) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      else child.kill('SIGTERM');
    }
  }

  /** Окно консоли с `claude auth login`: вход делает сам человек в браузере, токен хранит Claude Code. */
  openLogin() {
    const claude = store.getSettings().dev.claudePath || 'claude';
    if (isWin) spawn(`start "Вход в Claude" cmd /k ${quoteCmdArg(claude)} auth login`, { shell: true, detached: true }).unref();
    else spawn('x-terminal-emulator', ['-e', `${claude} auth login`], { detached: true }).unref();
  }

  /** Интерактивная сессия Claude в терминале в папке задачи. */
  openTerminal(id) {
    const r = this.runs.get(id);
    const dir = r?.cwd || r?.dir;
    if (!dir || !fs.existsSync(dir)) throw new Error('Нет рабочей папки');
    const claude = store.getSettings().dev.claudePath || 'claude';
    const resume = r.sessionId ? ` --resume ${r.sessionId}` : '';
    if (isWin) spawn(`start "${r.id}" /D "${dir}" cmd /k ${quoteCmdArg(claude)}${resume}`, { shell: true, detached: true }).unref();
    else spawn('x-terminal-emulator', ['-e', `${claude}${resume}`], { cwd: dir, detached: true }).unref();
  }

  openEditor(id) {
    const r = this.runs.get(id);
    const dir = r?.dir || r?.cwd;
    if (!dir || !fs.existsSync(dir)) throw new Error('Нет рабочей папки');
    spawn(`code ${quoteCmdArg(dir)}`, { shell: true, detached: true, windowsHide: true }).unref();
  }

  async diff(id) {
    const r = this.runs.get(id);
    if (!r) return '';
    const parts = [];
    for (const repo of r.repos) {
      if (!fs.existsSync(repo.worktree)) continue;
      const d = await git(repo.worktree, ['diff', `origin/${repo.base}...HEAD`]).catch((e) => e.message);
      const wip = await git(repo.worktree, ['diff', 'HEAD']).catch(() => '');
      parts.push(`### ${repo.name} (${repo.branch} ← origin/${repo.base})\n${d || '(нет изменений)'}${wip ? `\n\n### ${repo.name}: незакоммиченное\n${wip}` : ''}`);
    }
    return parts.join('\n\n');
  }

  fullLog(id) { return this.runs.get(id)?.log || []; }

  /** Удалить worktree (ветки остаются) и запись о запуске. */
  async remove(id) {
    const r = this.runs.get(id);
    if (!r) return;
    if (ACTIVE.includes(r.status)) throw new Error('Сначала остановите агента');
    for (const repo of r.repos) {
      // чужой worktree (ветка была открыта в Claude Code / другом месте) не трогаем
      if (!repo.shared && fs.existsSync(repo.worktree)) await git(repo.repoPath, ['worktree', 'remove', '--force', repo.worktree]).catch(() => {});
    }
    // Пустую папку задачи убираем только внутри папки worktree (у ревью r.dir нет — там корень клона)
    const root = path.resolve(store.getSettings().dev.worktreesDir);
    if (r.dir && path.resolve(r.dir).startsWith(root + path.sep)) {
      try { fs.rmdirSync(r.dir); } catch { /* в папке остались файлы — не трогаем */ }
    }
    // вложения из чата этого запуска — наша служебная папка, удаляем вместе с запуском
    try { fs.rmSync(attachDir(r), { recursive: true, force: true }); } catch { /* не критично */ }
    this.runs.delete(id);
    store.setState('runs', this.list());
    this.emit('removed', id);
  }
}

module.exports = { DevRunner };
