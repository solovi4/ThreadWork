import React, { useEffect, useState } from 'react';
import { api, Modal, ago } from './ui.jsx';

const tone = (used) => (used >= 90 ? 'bad' : used >= 70 ? 'warn' : 'ok');

function Meter({ used, wide }) {
  return (
    <span className={`meter ${wide ? 'wide' : ''}`}>
      <i className={tone(used)} style={{ width: `${Math.max(2, used)}%` }} />
    </span>
  );
}

const kTok = (n) => (n >= 1000000 ? `${(n / 1000000).toFixed(n % 1000000 ? 1 : 0)}M` : `${Math.round(n / 1000)}k`);

const mins = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return m < 1 ? '<1 мин' : m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч ${m % 60} мин`; };

/** Полоска над полем ввода чата: агенты сессии (как в Claude Code) и заполнение контекста (лимиты — в шапке). */
export function LimitsBar({ context, agents, procCount = 0 }) {
  const ctx = context?.tokens ? context : null;
  const running = Object.values(agents?.running || {});
  const [, tick] = useState(0);
  useEffect(() => { if (!running.length) return; const t = setInterval(() => tick((x) => x + 1), 30000); return () => clearInterval(t); }, [running.length]);
  return (
    <div className="limitsbar-wrap">
    {running.length > 0 && (
      <div className="agentlist">
        {running.sort((a, b) => a.startedAt - b.startedAt).map((a, i) => (
          <div key={i} className="agentrow xs">
            <span className="dot" /> <b>{a.desc}</b>{a.type && a.type !== 'general-purpose' ? <span className="faint"> · {a.type}</span> : null}
            <span className="faint"> · {mins(Date.now() - a.startedAt)}{a.bg ? ' · в фоне' : ''}</span>
            {a.last && <span className="muted agentlast"> · {a.last}</span>}
          </div>
        ))}
      </div>
    )}
    <div className="limitsbar">
      <span className="usage-item" title="Агенты (субагенты) Claude в этой сессии: сколько работает сейчас и сколько уже закончили">
        <span className="faint">Агенты</span>{' '}
        {running.length ? <b style={{ color: "var(--accent)" }}>{running.length} работа{running.length === 1 ? 'ет' : 'ют'}</b> : <span className="faint">нет активных</span>}
        {agents?.finished ? <span className="faint xs"> · готово {agents.finished}</span> : null}
        {procCount > 1 ? <span className="faint xs"> · процессов Claude {procCount}</span> : null}
      </span>
      <span className="usage-item" title={ctx ? `${ctx.tokens.toLocaleString('ru')} из ${ctx.window.toLocaleString('ru')} токенов${ctx.model ? ` · ${ctx.model}` : ''}` : 'Появится после первого ответа Claude в этой сессии'}>
        <span className="faint">Контекст</span>{' '}
        {ctx ? <><b className={tone(ctx.pct)}>{ctx.pct}%</b><Meter used={ctx.pct} /><span className="faint xs">{kTok(ctx.tokens)} / {kTok(ctx.window)}</span></> : <span className="faint">—</span>}
      </span>
      {ctx && ctx.pct >= 80 && <span className="xs warn">контекст почти заполнен — Claude скоро сожмёт историю; для нового этапа лучше новая сессия</span>}
    </div>
    </div>
  );
}

/** Истёк вход Claude Code: кнопка открывает консоль с `claude auth login`. */
export function LoginHint({ after = 'нажми «Обновить»' }) {
  return (
    <div className="err" style={{ margin: '0 0 10px', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
      <span>Claude Code не может работать: истёк вход. Нажми кнопку, войди в браузере, потом {after}.</span>
      <button className="small primary" onClick={() => api.claudeLogin().catch((e) => alert(e.message))}>Войти в Claude</button>
    </div>
  );
}

/** Лимиты Claude в шапке: сессия и неделя; по клику — подробности. */
export default function UsageWidget({ open, setOpen }) {
  const [state, setState] = useState({ loading: true });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.usage(false).then((d) => setState({ data: d })).catch((e) => setState({ error: e.message }));
    return api.onUsage((r) => setState((prev) => (r.ok ? { data: r.data } : { ...prev, error: r.error, auth: !!r.auth })));
  }, []);

  async function refresh() {
    setBusy(true);
    try { setState({ data: await api.usage(true) }); } catch (e) { setState((p) => ({ ...p, error: e.message })); } finally { setBusy(false); }
  }

  const limits = state.data?.limits || [];
  const session = limits.find((l) => l.key === 'session');
  const week = limits.find((l) => l.key === 'week');

  return (
    <>
      <button className="usage-btn" onClick={() => setOpen(true)} title="Лимиты Claude — подробнее">
        {state.auth ? <span className="small bad">Claude: нужен вход</span>
          : state.loading && !state.data ? <span className="faint small">Claude…</span>
          : !limits.length ? <span className="faint small">Лимиты Claude: нет данных</span>
          : (
            <>
              {session && <span className="usage-item"><span className="faint">Сессия</span> <b className={tone(session.used)}>{session.used}%</b><Meter used={session.used} /></span>}
              {week && <span className="usage-item"><span className="faint">Неделя</span> <b className={tone(week.used)}>{week.used}%</b><Meter used={week.used} /></span>}
            </>
          )}
      </button>
      {open && (
        <Modal onClose={() => setOpen(false)}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
            <h3 style={{ margin: 0 }}>Лимиты Claude</h3>
            <span className="spacer" />
            <span className="xs faint">{state.data ? `обновлено ${ago(state.data.checkedAt)}` : ''}</span>
            <button className="small" disabled={busy} onClick={refresh}>{busy ? 'Обновляю…' : 'Обновить'}</button>
          </div>
          {state.error && <div className="err" style={{ margin: '0 0 10px' }}>{state.error}</div>}
          {state.auth && <LoginHint />}
          {limits.map((l) => (
            <div key={l.key} className="usage-row">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                <b>{l.label}</b>
                <span><b className={tone(l.used)}>{l.used}%</b> <span className="muted">использовано · осталось {l.left}%</span></span>
              </div>
              <Meter used={l.used} wide />
              {l.resets && <div className="xs faint">сброс: {l.resets}</div>}
            </div>
          ))}
          {state.data?.details && (
            <details style={{ marginTop: 10 }}>
              <summary className="small muted" style={{ cursor: 'pointer' }}>На что уходит лимит (по сессиям на этом компьютере)</summary>
              <pre className="usage-details">{state.data.details}</pre>
            </details>
          )}
          <div className="xs faint" style={{ marginTop: 10 }}>Данные — команда /usage Claude Code. Обновляются раз в 5 минут и после каждого запуска агента; при 90% сессии придёт уведомление.</div>
        </Modal>
      )}
    </>
  );
}
