import React, { useEffect, useRef, useState } from 'react';
import { api, Chip, Modal, fmtDur, ago, RUN_STATUS, renderMd, ApprovalAsks, pendingAsks, FindingsAsks, pendingFindings, PlanAsk, pendingPlan } from './ui.jsx';
import { ClaudeTimeBox } from './Time.jsx';
import { LimitsBar, LoginHint } from './Usage.jsx';
import { runSearchText, matchesQuery } from './search.mjs';
import { isUnread } from './unread.mjs';
import { timeChat, clock, durText, stopwatch } from './chattime.mjs';

/** Шапка ревью: мой раунд по каждому MR и публикуются ли новые замечания сразу или идут мне на решение. */
/** claude-opus-5[1m] → Opus 5 · 1M */
function modelLabel(m) {
  const one = /\[1m\]/i.test(m);
  const base = String(m).replace(/\[[^\]]*\]$/, '').replace(/^claude-/, '').replace(/-(\d+)-(\d+)$/, ' $1.$2').replace(/-(\d+)$/, ' $1');
  return base.charAt(0).toUpperCase() + base.slice(1) + (one ? ' · 1M' : '');
}

function reviewModeText(modes) {
  if (!modes?.length) return 'раунд определится при запуске';
  const one = (m) => `раунд ${m.round}${m.self ? ' (свой MR)' : ''} · ${m.askMode ? 'новые замечания — на твоё решение' : 'замечания публикуются сразу'}`;
  return modes.length === 1 ? one(modes[0]) : modes.map((m) => `${m.ref}: ${one(m)}`).join('; ');
}

/**
 * Лог запуска → сообщения чата: мои сообщения, ответы Claude и свёрнутые блоки его действий
 * (команды, правки, служебные строки) между ними.
 */
function toChat(log) {
  const out = [];
  let act = null;
  const flushAct = () => { if (act) { out.push(act); act = null; } };
  for (const e of log) {
    if (e.kind === 'user') { flushAct(); out.push({ type: 'user', text: e.text, t: e.t }); continue; }
    if (e.kind === 'text') { flushAct(); out.push({ type: 'claude', text: e.text, t: e.t }); continue; }
    if (e.kind === 'result') {
      flushAct();
      const last = out[out.length - 1];
      const meta = { costUsd: e.costUsd, turns: e.turns, isError: e.isError };
      if (last?.type === 'claude' && last.text.trim() === String(e.text || '').trim()) { last.meta = meta; last.tEnd = e.t; continue; }
      // итог обычно повторяет последний ответ — не дублируем, а подписываем его
      if (e.text) out.push({ type: 'claude', text: e.text, t: e.t, meta });
      continue;
    }
    act ||= { type: 'act', items: [], errors: 0 };
    act.items.push(e);
    if (e.kind === 'error') act.errors++;
  }
  flushAct();
  return out;
}

function Activity({ a }) {
  const last = a.items[a.items.length - 1];
  return (
    <details className={`act ${a.errors ? 'has-err' : ''}`}>
      <summary>
        ⚙ {a.items.length} {a.items.length === 1 ? 'действие' : a.items.length < 5 ? 'действия' : 'действий'}
        {a.errors ? <span className="bad"> · {a.errors} с ошибкой</span> : null}
        {a.ms != null && <span title="сколько шёл этот блок действий"> · ⏱ {durText(a.ms)}</span>}
        <span className="faint"> · {String(last.text).split('\n')[0].slice(0, 110)}</span>
      </summary>
      {a.items.map((e, i) => (
        <div key={i} className={`act-line ${e.kind}`}>{e.kind === 'tool' ? '› ' : ''}{e.text}</div>
      ))}
    </details>
  );
}

/** Окно «Подключить сессию Claude Code»: сессии из папок рабочих проектов, ключ задачи, подключение. */
function AttachSession({ onClose, onDone }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [keys, setKeys] = useState({});
  const [busy, setBusy] = useState('');
  useEffect(() => {
    api.ccSessions().then((d) => { setData(d); setKeys(Object.fromEntries(d.sessions.map((x) => [x.sessionId, x.key || '']))); })
      .catch((e) => setErr(e.message));
  }, []);
  async function attach(x) {
    setErr('');
    if (x.maybeOpen && !window.confirm('В эту сессию писали меньше 2 минут назад: возможно, она ещё открыта. Подключай, только если закрыла её там. Подключить?')) return;
    setBusy(x.sessionId);
    try { const run = await api.ccAttach(x.sessionId, String(keys[x.sessionId] || '').trim().toUpperCase(), x.title); onDone(run); }
    catch (e) { setErr(e.message); } finally { setBusy(''); }
  }
  return (
    <Modal wide onClose={onClose}>
      <h3 style={{ marginTop: 0 }}>Подключить сессию Claude Code</h3>
      <div className="xs muted" style={{ marginBottom: 8 }}>
        Сессии с этого компьютера (терминал, приложение Claude, IDE) из папок рабочих проектов{data?.roots?.length ? `: ${data.roots.join(', ')}` : ''}.
        После подключения пиши в неё здесь, а в старом окне не продолжай — одну сессию нельзя вести в двух местах.
      </div>
      {err && <div className="err" style={{ margin: '0 0 8px' }}>{err}</div>}
      {!data && !err && <div className="muted">Ищу сессии…</div>}
      {data && !data.roots.length && <div className="muted">В Настройки → Проекты не указаны пути репозиториев.</div>}
      {data && data.roots.length > 0 && !data.sessions.length && <div className="muted">Сессий в папках рабочих проектов не нашлось.</div>}
      <div className="cclist">
        {data?.sessions.map((x) => (
          <div key={x.sessionId} className="ccrow">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div><b>{x.title || x.firstPrompt.slice(0, 90) || x.sessionId}</b>{x.maybeOpen && <Chip tone="warn">возможно, открыта</Chip>}{!x.cwdExists && <Chip tone="neu">папки нет</Chip>}</div>
              <div className="xs muted">{ago(x.updatedAt)} · {x.userTurns} сообщ. · {x.gitBranch ? `ветка ${x.gitBranch} · ` : ''}{x.cwd}</div>
              {x.title && x.firstPrompt && <div className="xs faint ccprompt">{x.firstPrompt}</div>}
            </div>
            <input className="cckey" placeholder="NHQ-1234" value={keys[x.sessionId] || ''} onChange={(e) => setKeys((k) => ({ ...k, [x.sessionId]: e.target.value }))} />
            <button className="primary" disabled={!!busy || !/^[A-Za-z][A-Za-z0-9]+-\d+$/.test(String(keys[x.sessionId] || '').trim())} onClick={() => attach(x)}>{busy === x.sessionId ? 'Подключаю…' : 'Подключить'}</button>
          </div>
        ))}
      </div>
    </Modal>
  );
}

/** «Не мои» — ревью MR коллег; всё остальное (мои задачи, саморевью, подключённые сессии) — «Мои». */
const isOthers = (r) => r.line === 'review' && !r.self;
const needsMe = (r) => r.needsAnswer || pendingFindings(r).length > 0 || pendingAsks(r).length > 0 || pendingPlan(r);
const lineLabel = (r) => (r.line === 'review' ? 'ревью' : r.line === 'plan' ? 'план' : r.imported ? 'Claude Code' : r.line);

export default function Dev({ runs, focus, seen, markSeen }) {
  const [sel, setSel] = useState(focus?.id || runs[0]?.id);
  const [scope, setScope] = useState(() => { const f = runs.find((r) => r.id === focus?.id); return f && isOthers(f) ? 'others' : 'mine'; });
  useEffect(() => {
    if (!focus?.id) return;
    setSel(focus.id);
    const f = runs.find((r) => r.id === focus.id);
    if (f) setScope(isOthers(f) ? 'others' : 'mine');
  }, [focus]);
  const [q, setQ] = useState('');
  const inScope = runs.filter((r) => (scope === 'others') === isOthers(r));
  const shown = inScope.filter((r) => matchesQuery(runSearchText(r), q));
  const run = runs.find((r) => r.id === sel && (scope === 'others') === isOthers(r));
  const [attachOpen, setAttachOpen] = useState(false);
  const unread = (r) => !!seen && isUnread(r, seen);
  // открытый чат — прочитан, в том числе когда новый ответ приходит, пока он открыт
  useEffect(() => { if (run && unread(run)) markSeen(run.id); }, [run?.id, run?.finishedAt, run?.status]);
  const working = (others) => runs.filter((r) => isOthers(r) === others && ['running', 'preparing', 'queued'].includes(r.status)).length;
  const Busy = ({ others }) => { const n = working(others); return n ? <span className="tabbusy" title={`Claude работает: ${n}`}><span className="dot" />{n}</span> : null; };
  const count = (others) => { const l = runs.filter((r) => isOthers(r) === others); const n = l.filter(needsMe).length; const u = l.filter(unread).length; return `${l.length}${n ? ` · ❓${n}` : ''}${u ? ` · ●${u}` : ''}`; };

  return (
    <>
      <div className="runs">
        <div className="runs-tools">
          <span className="seg">
            <button className={scope === 'mine' ? 'on' : ''} onClick={() => setScope('mine')}>Мои ({count(false)})<Busy others={false} /></button>
            <button className={scope === 'others' ? 'on' : ''} onClick={() => setScope('others')} title="Ревью MR коллег">Не мои ({count(true)})<Busy others /></button>
          </span>
          <button className="small" onClick={() => setAttachOpen(true)} title="Подключённая сессия появится во вкладке «Мои»">Подключить сессию Claude Code</button>
          <input type="search" className="runs-search" placeholder="Поиск: ключ, название, ветка, ответ Claude" title="Несколько слов — ищутся все сразу. Esc — очистить"
            value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setQ(''); }} />
          {q && <span className="xs muted">{shown.length} из {inScope.length}</span>}
        </div>
        {attachOpen && <AttachSession onClose={() => setAttachOpen(false)} onDone={(r) => { setAttachOpen(false); setScope('mine'); setSel(r.id); }} />}
        {!shown.length && q && inScope.length > 0 && <div className="empty">Ничего не нашлось по «{q}».</div>}
        {!inScope.length && <div className="empty">{scope === 'others' ? 'Ревью чужих MR пока нет. Запускается из вкладки «Ревью».' : 'Запусков пока нет. Нажми «В разработку» на карточке задачи.'}</div>}
        {shown.map((r) => {
          const [tone, text] = RUN_STATUS[r.status] || ['neu', r.status];
          return (
            <div key={r.id} className={`run ${sel === r.id ? 'sel' : ''} ${unread(r) ? 'unread' : ''}`} onClick={() => setSel(r.id)}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>{unread(r) && <span className="newdot" title="Новый ответ Claude — чат ещё не открыт" />}<span className="key">{r.key}</span> <span className="faint xs">{lineLabel(r)}</span></span>
                {r.needsAnswer ? <Chip tone="bad">❓ ждёт ответа</Chip>
                  : pendingFindings(r).length ? <Chip tone="bad">❓ замечания: решить</Chip>
                  : pendingAsks(r).length ? <Chip tone="ok">✓ апрув?</Chip>
                  : pendingPlan(r) ? <Chip tone="ok">📝 план: в Jira?</Chip>
                  : r.planAsk?.state === 'published' && r.status === 'done' ? <Chip tone="ok">📝 план в Jira</Chip>
                  : <Chip tone={tone}>{text}</Chip>}
              </div>
              <div className="small">{r.summary}</div>
              <div className="xs muted">{r.lastText?.slice(0, 120)}</div>
            </div>
          );
        })}
      </div>
      {run ? <RunDetail key={run.id} run={run} /> : <div className="empty" style={{ flex: 1 }}>Выбери запуск слева</div>}
    </>
  );
}

function RunDetail({ run }) {
  const [log, setLog] = useState([]);
  const [msg, setMsg] = useState('');
  const [diff, setDiff] = useState(null);
  const [showTime, setShowTime] = useState(false);
  const [note, setNote] = useState('');
  const logRef = useRef(null);
  const active = ['running', 'preparing', 'queued'].includes(run.status);
  const isReview = run.line === 'review';
  const isPlan = run.line === 'plan';

  // Лог подгружаем при изменении записи (update приходит без лога)
  useEffect(() => { api.devLog(run.id).then(setLog); }, [run.id, run.logSize, run.updatedAt]);
  useEffect(() => { const el = logRef.current; if (el) el.scrollTop = el.scrollHeight; }, [log.length, run.needsAnswer, pendingAsks(run).length, pendingFindings(run).length, run.planAsk?.state, active]);
  const { chat, turnStart } = timeChat(toChat(log), { open: active });
  // живой счётчик идущего хода
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!active) return; setNow(Date.now()); const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, [active]);

  const act = (fn) => async () => {
    setNote('');
    try { const r = await fn(); if (Array.isArray(r)) setNote(r.join('\n')); } catch (e) { setNote(e.message); }
  };
  // вложения: 📎, вставка из буфера (скриншот) или перетаскивание в чат
  const [files, setFiles] = useState([]);
  const [drag, setDrag] = useState(false);
  const fileRef = useRef(null);
  const addFiles = (list) => {
    const arr = [...(list || [])].filter((f) => f.size > 0 || f.type);
    if (!arr.length) return;
    setFiles((cur) => [...cur, ...arr.map((f, i) => {
      // у вставленного скриншота имени нет (или «image.png») — даём понятное
      const ext = (f.type.split('/')[1] || 'bin').replace('jpeg', 'jpg').replace(/\W.*$/, '');
      const name = f.name && f.name !== 'image.png' ? f.name : `screenshot-${Date.now()}${arr.length > 1 ? `-${i + 1}` : ''}.${ext}`;
      return { file: f, name };
    })]);
  };
  const canSend = !active && run.sessionId && (msg.trim() || files.length);
  async function send() {
    if (!canSend) return;
    try {
      const payload = await Promise.all(files.map(async (x) => ({ name: x.name, data: new Uint8Array(await x.file.arrayBuffer()) })));
      await api.devContinue(run.id, msg.trim(), payload);
      setMsg(''); setFiles([]);
    } catch (e) { setNote(e.message); }
  }

  const [tone, text] = RUN_STATUS[run.status] || ['neu', run.status];
  return (
    <div className="rundetail">
      <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)', background: 'var(--surface)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="key">{run.key}</span><b>{run.summary}</b><Chip tone={tone}>{text}</Chip>
          <span className="spacer" />
          {run.context?.model && <span className="xs" title="модель и усилие (effort) сессии Claude">{modelLabel(run.context.model)}{run.context.effort ? ` · ${run.context.effort}` : ''}</span>}
          <span className="xs muted">агент {fmtDur((run.agentMs || 0) / 1000)} · ${(run.costUsd || 0).toFixed(2)} · {ago(run.updatedAt)}</span>
        </div>
        <div className="xs muted" style={{ margin: '4px 0' }}>{isReview ? `/mr-review из ${run.cwd || '…'} · ${reviewModeText(run.reviewModes)}` : isPlan ? `план задачи, только чтение${run.planRepos?.length ? ` · код: ${run.planRepos.map((x) => x.name).join(', ')}` : ''} · в Jira публикует ThreadWork` : run.imported ? `сессия Claude Code из ${run.cwd}${run.imported.branch ? ` · ветка ${run.imported.branch}` : ''}` : run.dir}</div>
        <div>
          {(run.repos || []).map((r) => (
            <Chip key={r.name} tone={r.git?.unpushed ? 'warn' : 'neu'}>
              {r.name}: {r.branch} → {r.base}
              {r.git ? ` · ${r.git.commits} комм.${r.git.unpushed ? `, ${r.git.unpushed} не запушено` : ''}${r.git.uncommitted ? `, ${r.git.uncommitted} изм. без коммита` : ''}${r.git.untracked ? `, ${r.git.untracked} неотслеж.` : ''}` : ''}
            </Chip>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
          {active && <button onClick={act(() => api.devStop(run.id))}>Стоп</button>}
          <button onClick={act(() => api.devTerminal(run.id))}>Терминал</button>
          <button className={showTime ? 'primary' : ''} onClick={() => setShowTime((v) => !v)}>Время → Tempo</button>
          {!isReview && !isPlan && <button onClick={act(() => api.devEditor(run.id))}>VS Code</button>}
          {!isReview && !isPlan && !run.imported && <button onClick={act(async () => setDiff(await api.devDiff(run.id)))}>Diff</button>}
          {/* у подключённой сессии свои ветки появляются после работы с MR (замечания, конфликт) — пушит их человек этой кнопкой */}
          {!isReview && !isPlan && (!run.imported || run.repos?.length > 0) && <button disabled={active} onClick={act(() => api.devPushMr(run.id))}>Push и MR</button>}
          <span className="spacer" />
          <button disabled={active} onClick={act(() => api.devRemove(run.id))}>{isReview || isPlan || run.imported ? 'Убрать из списка' : 'Удалить worktree'}</button>
        </div>
        {showTime && <ClaudeTimeBox issueKey={run.key} agentSeconds={Math.round((run.agentMs || 0) / 1000)} />}
        {run.authError && !active && <div style={{ marginTop: 8 }}><LoginHint after="повтори: отправь сообщение в чат или запусти задачу снова" /></div>}
        {(note || run.error) && <div className="err" style={{ margin: '8px 0 0' }}>{note || run.error}</div>}
      </div>
      <div className="chat" ref={logRef}>
        {chat.map((m, idx) => {
          if (m.type === 'act') return (
            <React.Fragment key={idx}>
              <Activity a={m} />
              {m.turnMs != null && <div className="stamp act-stamp">{clock(m.items[m.items.length - 1]?.t)} · <b>этап {durText(m.turnMs)}</b></div>}
            </React.Fragment>
          );
          if (m.type === 'user') return (
            <div key={idx} className="msg me">
              <div className="bubble">{m.text}</div>
              <div className="stamp" title={m.t ? new Date(m.t).toLocaleString() : ''}>{clock(m.t)}{m.waitMs != null && <> · ответ через {durText(m.waitMs)}</>}</div>
            </div>
          );
          return (
            <div key={idx} className="msg claude">
              <div className="who">Claude</div>
              <div className={`bubble ${m.meta?.isError ? 'err-bubble' : ''}`}>
                {/* строки «QUESTION:» показываем в карточке вопросов ниже, а не дважды */}
                {/* у плана английский блок для Jira — в карточке «План задачи», в чате — только русская версия */}
                {renderMd((isPlan ? m.text.replace(/^=== PLAN ===\s*$[\s\S]*?(?:^=== END PLAN ===\s*$|(?![\s\S]))/gm, '_Английский текст для Jira — в карточке «План задачи» ниже._') : m.text).replace(/^\s*(?:[-*]\s+)?\**QUESTION\**\s*:.*$/gim, '').trim())}
                {m.meta && m.meta.costUsd != null && <div className="xs faint">${m.meta.costUsd.toFixed(2)} · {m.meta.turns} ходов</div>}
              </div>
              <div className="stamp" title={m.t ? new Date(m.t).toLocaleString() : ''}>{clock(m.t)}{m.turnMs != null && <> · <b>этап {durText(m.turnMs)}</b></>}</div>
            </div>
          );
        })}
        {run.needsAnswer && (
          <div className="msg claude">
            <div className="who">Claude ждёт ответа</div>
            <div className="bubble ask">
              {(run.questions || []).map((q, i) => <div key={i} className="q">❓ {q}</div>)}
              <div className="xs muted" style={{ marginTop: 6 }}>Ответь ниже — сообщение продолжит эту же сессию.</div>
            </div>
          </div>
        )}
        <FindingsAsks run={run} />
        <ApprovalAsks run={run} />
        {!active && <PlanAsk run={run} />}
        {active && <div className="typing"><span /><span /><span /> Claude {run.status === 'queued' ? 'в очереди' : run.status === 'preparing' ? 'готовит рабочую папку' : 'работает'}…{turnStart ? <b className="stopwatch" title={`с ${clock(turnStart)}`}>{stopwatch(now - turnStart)}</b> : null}</div>}
      </div>
      <LimitsBar context={run.context} agents={run.agents} procCount={run.procCount} />
      {files.length > 0 && (
        <div className="attachments">
          {files.map((x, i) => (
            <span key={i} className="attach" title={`${x.name} · ${Math.max(1, Math.round(x.file.size / 1024))} КБ`}>
              📎 {x.name}
              <button className="x" title="Убрать" onClick={() => setFiles((cur) => cur.filter((_, j) => j !== i))}>×</button>
            </span>
          ))}
        </div>
      )}
      {isReview && !active && (run.reviewSessions || []).length > 1 && (
        <div className="xs muted" style={{ padding: '4px 14px', display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          Чат с ревью:
          {run.reviewSessions.map((s) => (
            <button key={s.ref} className={`small ${run.chatRef === s.ref ? 'primary' : ''}`} onClick={act(() => api.devReviewSession(run.id, s.ref))}>{s.ref}</button>
          ))}
        </div>
      )}
      <div className={`composer ${drag ? 'drag' : ''}`}
        onDragOver={(e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); setDrag(true); } }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); addFiles(e.dataTransfer.files); }}>
        <input ref={fileRef} type="file" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
        <button title="Приложить файлы (можно и вставить скриншот Ctrl+V или перетащить файлы сюда)" disabled={!run.sessionId} onClick={() => fileRef.current?.click()}>📎</button>
        <textarea placeholder={!run.sessionId ? (isReview && (run.reviewSessions || []).length > 1 ? 'Выбери MR выше — сообщение продолжит его сессию ревью' : 'Сессии ещё нет') : run.needsAnswer ? 'Ответь Claude… (Enter — отправить, Shift+Enter — новая строка, Ctrl+V — вставить скриншот)' : 'Сообщение Claude в эту же сессию (Enter — отправить, Shift+Enter — новая строка, Ctrl+V — вставить скриншот)'}
          value={msg} onChange={(e) => setMsg(e.target.value)}
          onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (canSend) send(); }
          }} />
        <button className="primary" disabled={!canSend} title={active ? 'Claude ещё работает — отправить можно после ответа' : ''} onClick={send}>Отправить</button>
      </div>
      {diff != null && (
        <Modal wide onClose={() => setDiff(null)}>
          <h3>Diff {run.key} ({run.line})</h3>
          <div className="diff">
            {diff.split('\n').map((l, i) => (
              <div key={i} className={l.startsWith('###') ? 'hd' : l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : ''}>{l || ' '}</div>
            ))}
          </div>
        </Modal>
      )}
    </div>
  );
}
