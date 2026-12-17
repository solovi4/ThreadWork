const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => async (...args) => {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};

const on = (channel) => (cb) => {
  const fn = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
};

contextBridge.exposeInMainWorld('api', {
  getSettings: call('settings:get'),
  setSettings: call('settings:set'),
  setSecret: call('secret:set'),
  checkJira: call('check:jira'),
  checkGitlab: call('check:gitlab'),
  checkTempo: call('check:tempo'),
  timeList: call('time:list'),
  timeOwners: call('time:owners'),
  timeLog: call('time:log'),
  timeRemove: call('time:remove'),
  timeDay: call('time:day'),
  onTime: on('time'),
  boards: call('jira:boards'),
  refresh: call('refresh'),
  summary: call('issue:summary'),
  transitions: call('issue:transitions'),
  transition: call('issue:transition'),
  worklog: call('issue:worklog'),
  devList: call('dev:list'),
  devLog: call('dev:log'),
  devStartTask: call('dev:startTask'),
  devFindPlan: call('dev:findPlan'),
  devStartPlan: call('dev:startPlan'),
  devPublishPlan: call('dev:publishPlan'),
  devConflict: call('dev:conflict'),
  devThreads: call('dev:threads'),
  devReview: call('dev:review'),
  devFixReview: call('dev:fixReview'),
  devApprove: call('dev:approve'),
  devReviewSession: call('dev:reviewSession'),
  devDecideFindings: call('dev:decideFindings'),
  devContinue: call('dev:continue'),
  devStop: call('dev:stop'),
  devDiff: call('dev:diff'),
  devTerminal: call('dev:terminal'),
  claudeLogin: call('claude:login'),
  devEditor: call('dev:editor'),
  devPushMr: call('dev:pushMr'),
  devRemove: call('dev:remove'),
  ccSessions: call('cc:sessions'),
  ccModels: call('cc:models'),
  ccAttach: call('cc:attach'),
  openExternal: call('open:external'),
  testNotification: call('notify:test'),
  setTheme: call('theme:set'),
  dailyList: call('daily:list'),
  dailyRun: call('daily:run'),
  copy: call('clipboard:write'),
  onDaily: on('daily'),
  usage: call('usage:get'),
  planGet: call('plan:get'),
  planAnalyze: call('plan:analyze'),
  planStop: call('plan:stop'),
  planStart: call('plan:start'),
  onPlan: on('plan'),
  onUsage: on('usage'),
  pickFolder: call('dialog:folder'),
  onBoard: on('board'),
  onReviews: on('reviews'),
  onDevUpdate: on('dev:update'),
  onDevRemoved: on('dev:removed'),
  onNav: on('nav'),
});
