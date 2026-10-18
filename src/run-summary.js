/**
 * 一轮工具任务收工后的「一行实话」。
 *
 * 动作预算（src/action-budget.js）与完成条件（src/postcondition.js）在前两轮已经落地，
 * 但结论只躺在审计文件里 —— 界面上看不到「这一轮花了几个动作」「到底核对过没有」。
 * 用户能看到的只有模型自己说的话，那正好是这两道闸门想约束的东西。
 *
 * 口径（改之前先想清楚）：
 *   1. 只报**知道**的事。没有动作数就不写动作数，没有核对结论就不写核对结论；
 *      两者都没有返回 null，界面上就什么都不加，不用「已完成」凑一句。
 *   2. `unverified` 说的是「没核对成」，不是「通过」，也不是「失败」。三种结论的文字
 *      必须能一眼分开，否则等于把「没查」当成了「查过了」。
 *   3. 记的是本轮的**实际用量对上限**，上限缺席时只报用量（不编一个 24 出来）。
 *
 * 纯函数，不碰 fs、不碰 Electron，主进程与测试共用。
 */
'use strict';

const VERDICTS = ['met', 'unmet', 'unverified'];

const VERDICT_TEXT = {
  met: '完成条件已核对通过',
  unmet: '完成条件没通过',
  unverified: '完成条件没核对成'
};

const VERDICT_TONE = { met: 'ok', unmet: 'warn', unverified: 'warn' };

function count(value, min) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min ? n : null;
}

/**
 * @param {object} run 形如 tool-history 里的一条 run（actions / actionLimit / postcondition）
 * @returns {null|{actions:number|null, limit:number|null, verdict:string, tone:string, line:string}}
 */
function summarizeRun(run) {
  const r = run && typeof run === 'object' ? run : {};
  const actions = count(r.actions, 0);
  const limit = count(r.actionLimit, 1);
  const raw = r.postcondition && typeof r.postcondition === 'object' ? String(r.postcondition.status || '') : '';
  const verdict = VERDICTS.includes(raw) ? raw : '';
  const parts = [];
  if (actions !== null) {
    parts.push(limit !== null ? '本轮 ' + actions + '/' + limit + ' 个动作' : '本轮 ' + actions + ' 个动作');
  }
  if (verdict) parts.push(VERDICT_TEXT[verdict]);
  if (!parts.length) return null;
  return {
    actions,
    limit,
    verdict,
    tone: verdict ? VERDICT_TONE[verdict] : 'muted',
    line: parts.join(' · ')
  };
}

/** 给审计里的多条 run 加一行结论；formatter 由调用方决定（渲染层只负责摆）。 */
function decorateRuns(runs, summarize = summarizeRun) {
  return (Array.isArray(runs) ? runs : []).map(run => {
    const summary = summarize(run);
    return summary ? Object.assign({}, run, { summary }) : run;
  });
}

module.exports = { summarizeRun, decorateRuns, VERDICT_TEXT, VERDICTS };
