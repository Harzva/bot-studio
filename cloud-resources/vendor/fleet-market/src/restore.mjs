// 退回去：把一份升级 patch 里留的快照（`updates[].previous`）写回实例。
//
// 存在的理由很直接：上一轮答应过「换之前那份已存进 patch 的 updates[].previous，
// 要退回去照它写回即可」—— 那是**建议给人**，不是能力。一份没人读的快照，
// 和没留快照在效果上一样，只是让人以为有退路。
//
// 三条不可退让：
//   1. **退回去的产物也是一份 patch**，形状与升级产物一样（`updates[].patch`）。
//      宿主已经有一份「应用 patch」的实现，恢复不该逼它再学一套 —— 两套实现里
//      晚一步修的那个，会把人的内容写坏。
//   2. **恢复是写盘，不是查询**：既然和升级一样会覆盖，就不能比升级更宽松。
//      升级那里靠三方合并保住用户的改动，这里靠「先确认现在是升级写的那份」——
//      如果升级之后他又改过，那这份快照已经不是他想要的内容了，默认不动。
//   3. **版本不会跟着退**：写回的是人设与技能卡，模板版本仍是升级后的那一版。
//      这一条必须写进产物文件，否则「恢复了」会被读成「回到 1.0.0」。
import { UPGRADE_SCHEMA, PATCH_FIELDS, INSTALLED_SCHEMA } from './update.mjs';

export const RESTORE_SCHEMA = 'openbot.market.restore/1';

// 每个字段落回实例时的类型。写错类型不会报错，只会在界面上变成空白或 NaN ——
// 所以先在这里判，而不是等宿主渲染出来才发现。
const FIELD_TYPES = {
  persona: 'string',
  skills: 'array',
  model: 'string',
  temperature: 'number',
  avatar: 'string',
  color: 'string'
};

const clone = (value) => JSON.parse(JSON.stringify(value));

/**
 * 「实例现在这个值，还是不是升级当时写进去的那个」。
 *
 * 颜色要单独说一句：模板校验会把 `#abcdef` 统一成大写 `#ABCDEF`（见 manifest.mjs），
 * 于是「升级写的」和「实例里的」只差大小写。照字节比就会得出「你升级之后改过颜色」——
 * 而用户根本没动过，他只是被告知改过。判定要按颜色的语义比，不是按字符串。
 */
function sameValue(a, b) {
  const hex = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
  if (hex(a) && hex(b)) return a.toUpperCase() === b.toUpperCase();
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 「这一台为什么没退回去」的一句话。
 *
 * 只写一份：摘要、命令行、以后界面都从这里取。两份实现迟早一边认识
 * `changed-since`、另一边还在说「不知道」—— 而那两句话指向的动作完全不同。
 */
export function whySkipped(reason) {
  switch (reason) {
    case 'no-snapshot':
      return '当时没留快照（那次升级没给 --current），没有可以写回去的内容';
    case 'bot-missing':
      return '实例里没有这个 botId 的机器人了（删掉了，或者记录对不上）';
    case 'changed-since':
      return '升级之后你又改过这些字段，现在的内容已经不是升级写的那份了';
    case 'nothing-to-restore':
      // 老版本的快照会带一些「那次根本没写」的字段（见第 25 轮修掉的 pickLocal）。
      // 这些字段的内容从来没被盖掉 —— 说成「退不回来」会让人以为丢了东西。
      return '这份快照里的字段，那次升级根本没写过（它们本来就没被改过，不用退）';
    case 'no-current':
      return '没给 --current，判不了升级之后有没有再改过';
    case 'version-moved':
      return '这台之后又换过版本，这份 patch 里的快照已经不是它现在的前一版了';
    case 'not-in-record':
      return '安装记录里没有这台机器人，这条 patch 不知道是从哪来的';
    default:
      return '原因不明';
  }
}

// 字段名是给程序看的，用户读的是「人设」不是 `persona`。
// 摘要里混着英文键名，等于让用户先去查文档才知道退回了什么。
const FIELD_LABEL = {
  persona: '人设',
  skills: '技能卡',
  model: '模型',
  temperature: '温度',
  avatar: '形象',
  color: '颜色'
};

/** 把字段名说成人话；不认识的键原样带出（宁可难看，也别悄悄吞掉）。 */
export function describeFields(fields) {
  return (fields || []).map((f) => FIELD_LABEL[f] || f).join('、');
}

/**
 * 读一份升级 patch，算「能退回什么」。
 *
 * @param {object} input
 *   input.patch   升级/回退 --apply 写出的那份 patch（已解析；`{patch, record}` 的外层由调用方剥）
 *   input.bots    实例现在的内容（--current）；不给就判不了「升级后有没有改过」
 *   input.record  安装记录（--installed）；给了才判得了「这台之后又换过版本」，也才记进账本
 *   input.force   判不了也照写（用过就不可逆，所以不给默认值）
 * @returns {{ok:boolean, errors:string[], warnings:string[], updates:Array, skipped:Array, kept:Array}}
 */
export function planRestore(input = {}) {
  const errors = [];
  const warnings = [];
  const patch = input.patch;
  const refuse = (message) => ({ ok: false, errors: [message], warnings, updates: [], skipped: [], kept: [] });

  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return refuse('读不到 patch 内容：要的是 upgrade / rollback --apply 写出的那个文件');
  }
  // schema 不是「格式洁癖」：这个文件会被写回实例，认错一种文件就是往人设里写别的东西。
  if (patch.schema !== UPGRADE_SCHEMA) {
    return refuse(`这不像升级 patch：schema 是 ${JSON.stringify(patch.schema)}，期望 ${UPGRADE_SCHEMA}。`
      + '恢复要的是 upgrade / rollback 加 --apply --out 写出的文件，不是配置包也不是安装记录');
  }
  if (!Array.isArray(patch.updates)) {
    return refuse('这份 patch 里没有 updates 数组：它可能是安装产物（fleet），不是换版本时的 patch');
  }

  // 安装记录是可选的，但**给了就必须是记录**：拿错文件却默默当没给，
  // 用户会以为「已经记进账本了」，而实际上什么都没写。
  const record = input.record === undefined || input.record === null ? null : input.record;
  if (record !== null) {
    if (typeof record !== 'object' || Array.isArray(record)) {
      return refuse('--installed 给的不是一份安装记录（是个数组或标量）');
    }
    if (record.schema !== INSTALLED_SCHEMA) {
      return refuse(`这不像安装记录：schema 是 ${JSON.stringify(record.schema)}，期望 ${INSTALLED_SCHEMA}。`
        + '记录是 install 时写出的那一份，不是 patch、也不是配置包');
    }
    if (!Array.isArray(record.bots)) {
      return refuse('安装记录里没有 bots 数组：不知道这个实例装过哪些机器人');
    }
    // 两份文件必须是同一件事的：拿错一份 patch 时，下面的 botId 大多对不上，
    // 但也有 id 恰好相同的情形 —— 那时会把「另一个条目的旧人设」写进这台。
    if (typeof patch.id === 'string' && typeof record.id === 'string' && patch.id !== record.id) {
      return refuse(`这份 patch 是 ${patch.id} 换版本时写的，记录里是 ${record.id} —— 两者对不上，先确认有没有拿错文件`);
    }
  }

  // 结构不对就整体拒绝，不做「跳过坏的那条、把好的写了」：写盘是覆盖，
  // 半份文件写进去之后，用户没法知道哪一半生效了。
  const seen = new Set();
  for (const [i, update] of patch.updates.entries()) {
    const label = (update && typeof update.botId === 'string' && update.botId) || `第 ${i + 1} 条`;
    if (!update || typeof update !== 'object' || Array.isArray(update)) {
      errors.push(`第 ${i + 1} 条 update 不是对象`);
      continue;
    }
    if (typeof update.botId !== 'string' || !update.botId.trim()) {
      errors.push(`第 ${i + 1} 条 update 没有 botId：不知道要写回哪台机器人`);
    } else if (seen.has(update.botId)) {
      // 同一个 botId 出现两次，写回顺序决定结果 —— 这种文件不该被接受。
      errors.push(`${update.botId} 在这份 patch 里出现了两次：不知道以哪一份为准`);
    } else {
      seen.add(update.botId);
    }
    if (update.patch !== undefined && (!update.patch || typeof update.patch !== 'object' || Array.isArray(update.patch))) {
      errors.push(`${label} 的 patch 不是对象：判不出它当时写了什么，就没法确认现在的内容还是不是升级后的样子`);
    }
    if (update.previous === undefined) continue;
    if (!update.previous || typeof update.previous !== 'object' || Array.isArray(update.previous)) {
      errors.push(`${label} 的 previous 不是对象`);
      continue;
    }
    for (const [field, value] of Object.entries(update.previous)) {
      if (!PATCH_FIELDS.includes(field)) {
        // 白名单就是产品保证：升级 patch 从不带 messages / memory / files，
        // 恢复这一侧要是收下了，就等于给「搬对话」开了一道后门。
        errors.push(`${label} 的 previous 里有 ${field}：恢复只写回模板字段（${PATCH_FIELDS.join(' / ')}），不认这个键`);
        continue;
      }
      const want = FIELD_TYPES[field];
      const got = Array.isArray(value) ? 'array' : typeof value;
      if (want && got !== want) errors.push(`${label} 的 previous.${field} 是 ${got}，应该是 ${want}`);
    }
  }
  if (errors.length) return { ok: false, errors, warnings, updates: [], skipped: [], kept: [] };

  const bots = Array.isArray(input.bots) ? input.bots : null;
  const force = input.force === true;
  const updates = [];
  const skipped = [];
  const kept = [];

  for (const update of patch.updates) {
    // 记录说这台已经换到别的版本了：这份 patch 里的快照是「更早那一次换版」留下的，
    // 写回去等于跨过一版往回跳。不拦的话，下面那条「升级之后你又改过」会把责任说成
    // 用户的动作 —— 而他只是又升了一版。
    const rec = record ? (record.bots.find((b) => b && b.botId === update.botId) || null) : undefined;
    if (record && !rec) {
      skipped.push({ botId: update.botId, why: 'not-in-record' });
      continue;
    }
    if (rec && update.templateVersion && rec.templateVersion !== update.templateVersion) {
      if (!force) {
        skipped.push({ botId: update.botId, why: 'version-moved' });
        continue;
      }
      warnings.push(`${update.botId}：记录里现在是 ${rec.templateVersion}，这份 patch 是换到 ${update.templateVersion} 那次留下的 —— 按 --force 照退，会跨过之后换上的那一版`);
    }

    const snapshot = update.previous;
    if (!snapshot || Object.keys(snapshot).length === 0) {
      skipped.push({ botId: update.botId, why: 'no-snapshot' });
      continue;
    }
    const fields = Object.keys(snapshot);

    // 没有实例内容 = 判不了「升级之后有没有再改过」。这时候照写就是「用未知换已知」，
    // 不给默认值：`--force` 是「我知道可能盖掉后来的改动」。
    if (!bots) {
      if (!force) {
        skipped.push({ botId: update.botId, why: 'no-current' });
        continue;
      }
      updates.push({
        botId: update.botId,
        ...(update.templateId ? { templateId: update.templateId } : {}),
        ...(update.templateVersion ? { templateVersion: update.templateVersion } : {}),
        patch: clone(snapshot),
        restored: fields,
        // 这几个字段没核对过就写了。报告里要能区分「核对过」和「没核对过」——
        // 都写成「已恢复」，用户没法判断要不要再自己看一眼。
        forced: fields,
        unverified: true
      });
      continue;
    }

    const bot = bots.find((b) => b && b.id === update.botId) || null;
    if (!bot) {
      skipped.push({ botId: update.botId, why: 'bot-missing' });
      continue;
    }

    const writeBack = {};
    const restored = [];
    const forcedFields = [];
    const keptSince = [];
    // 快照里有、patch 里却没有：那次升级**没写过**这个字段，所以用户的内容本来就没被盖掉。
    // 这不是「判不出」，是「不用退」—— 两句话说出去的效果正相反：
    // 「判不出」让用户以为有东西没救回来，而这里什么都没丢。
    let notWritten = 0;
    for (const field of fields) {
      const wrote = update.patch ? update.patch[field] : undefined;
      if (wrote === undefined) { notWritten += 1; continue; }
      if (force) { writeBack[field] = clone(snapshot[field]); restored.push(field); forcedFields.push(field); continue; }
      if (sameValue(bot[field], wrote)) {
        writeBack[field] = clone(snapshot[field]);
        restored.push(field);
      } else {
        keptSince.push(field);
      }
    }

    if (restored.length === 0) {
      // 三种「这台退不回去」要说成三句：升级后改过 / 本来就没写 / 压根没留快照。
      skipped.push({
        botId: update.botId,
        why: keptSince.length ? 'changed-since' : (notWritten === fields.length ? 'nothing-to-restore' : 'no-snapshot')
      });
      if (keptSince.length) kept.push({ botId: update.botId, fields: keptSince, why: 'changed-since' });
      continue;
    }

    updates.push({
      botId: update.botId,
      ...(update.templateId ? { templateId: update.templateId } : {}),
      ...(update.templateVersion ? { templateVersion: update.templateVersion } : {}),
      patch: writeBack,
      restored,
      ...(forcedFields.length ? { forced: forcedFields } : {})
    });
    // 部分退回也要报：只写回一半却只说「已恢复」，用户会以为整台都回去了。
    if (keptSince.length) kept.push({ botId: update.botId, fields: keptSince, why: 'changed-since' });
  }

  if (updates.length === 0) {
    const reasons = [...new Set(skipped.map((s) => s.why))];
    const lines = reasons.map((why) => `· ${whySkipped(why)}`);
    if (reasons.includes('no-current')) {
      lines.push('  要看看到底能退回什么，加上 --current=<bots.json>；确认要照写就加 --force（会盖掉升级之后的改动）。');
    }
    if (reasons.includes('version-moved')) {
      // 「之后又换过版本」的出路不是 --force，而是拿对文件：现在这一版的前一份内容，
      // 在之后那次换版本的 patch 里。跨版退只能是想清楚之后才做的事。
      lines.push('  要退的是现在这一版之前的内容，得用之后那次换版本写下的 patch；确认要跨版退就加 --force。');
    }
    if (reasons.includes('not-in-record')) {
      lines.push('  记录里没有这台，说明这份 patch 和手边这份记录不是同一次安装的 —— 先确认哪份是对的。');
    }
    return {
      ok: false,
      errors: ['这份 patch 里没有一台能退回去：', ...lines],
      warnings,
      updates: [],
      skipped,
      kept,
      source: patch,
      record
    };
  }
  // 只有一部分能退：不是错误，但必须说起来 —— 不然「退回了 2 台」会被读成「都退回来了」。
  if (skipped.length) {
    warnings.push(`这份 patch 里有 ${skipped.length} 台退不回去：${[...new Set(skipped.map((s) => s.why))].map((w) => whySkipped(w)).join('；')}`);
  }
  // 没给记录 = 这次恢复不进账本。不说的话，用户以为历史里那一笔自动会有。
  if (!record) {
    warnings.push('没给 --installed，这次恢复不会记进安装记录：事后查不到「这台被恢复过」，也判不了「之后又换过版本」');
  }

  return { ok: true, errors: [], warnings, updates, skipped, kept, source: patch, record };
}

/**
 * 把恢复记进安装记录。
 *
 * 为什么要记：`record.history` 是「这台经历了什么」的唯一来源。恢复写回了人设与技能卡，
 * 却没在账本上留痕，事后看到的内容和记录里的版本号对不上时，没有任何东西能解释。
 *
 * `direction: 'restore'` 是第三种条目，`from === to` 不是笔误 —— 恢复**不动版本**，
 * 这正是它和 upgrade / rollback 的区别。`patch` 里记的是「哪一次换版留下的快照」。
 */
function recordRestore(record, plan, source, now) {
  const at = new Date(now).toISOString();
  const entry = {
    direction: 'restore',
    from: record.version,
    to: record.version,
    at,
    ...(source && (source.from || source.to) ? { patch: { from: source.from, to: source.to } } : {}),
    fields: plan.updates.map((u) => ({ botId: u.botId, fields: u.restored }))
  };
  return {
    ...record,
    updatedAt: at,
    history: [...(Array.isArray(record.history) ? record.history : []), entry].slice(-20)
  };
}

/**
 * 把「能退回什么」落成文件。
 *
 * 产物故意和升级 patch 同形（`updates[].patch`）：宿主拿同一段代码就能应用。
 * 区别只在语义 —— 这个文件叫 restore，`restoredAt` 说明它是事后补的，
 * `templateVersion.unchanged` 说明版本没跟着退。
 */
export function applyRestore(plan, options = {}) {
  if (!plan || plan.ok !== true) return { ok: false, message: '没有可退回的内容，不生成文件', artifact: null };
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  // 计划自己带着来源与记录：调用方只要 applyRestore(plan) 就够，不必再传一遍 ——
  // 传两遍就会出现「文件里记的是 A、账本记的是 B」。
  const source = plan.source || options.source || {};
  const record = plan.record || options.record || null;
  const nextRecord = record ? recordRestore(record, plan, source, now) : null;
  const artifact = {
    schema: RESTORE_SCHEMA,
    restoredAt: new Date(now).toISOString(),
    // 从哪一份 patch 来。事后要能答「这次恢复依据的是哪次升级写下的快照」。
    // **别把 patch.id 叫成 patchId**：那个 id 是市场条目 id（demo/x），
    // 同一个模板的每一次升级都叫这个名字 —— 拿它标「哪一份」，等于什么都没标。
    // 真正能定位一份 patch 的是「哪个文件 + 它自己的写入时刻」。
    source: {
      ...(source.id ? { marketId: source.id } : {}),
      ...(source.direction ? { direction: source.direction } : {}),
      ...(source.from ? { from: source.from } : {}),
      ...(source.to ? { to: source.to } : {}),
      ...(source.updatedAt ? { patchUpdatedAt: source.updatedAt } : {}),
      ...(options.file ? { file: options.file } : {})
    },
    updates: plan.updates.map((u) => ({
      botId: u.botId,
      ...(u.templateId ? { templateId: u.templateId } : {}),
      ...(u.templateVersion ? { templateVersion: u.templateVersion } : {}),
      patch: u.patch
    })),
    // 退不回去的逐台点名：静默少退一台，用户会以为已经回到从前了。
    skipped: plan.skipped.map((s) => ({ botId: s.botId, why: s.why, detail: whySkipped(s.why) })),
    ...(plan.kept && plan.kept.length ? {
      kept: plan.kept.map((k) => ({ botId: k.botId, fields: k.fields, why: k.why }))
    } : {}),
    // 这一条不是客套话：恢复只写人设与技能卡，模板版本仍是升级后的那一版。
    // 不写进文件的话，「恢复了」会被读成「回到旧版本了」—— 那是另一件事，而且做不到。
    templateVersion: {
      unchanged: true,
      note: '恢复只写回人设与技能卡这类模板字段，模板版本不动（还是升级后的那一版）'
    },
    preserved: ['messages', 'memory', 'files', 'channels', 'credentials'],
    // 记录跟着产物一起给出：宿主存这一份，历史里就有了「这台被恢复过」那一笔。
    // 不另开一层 {patch, record} 的壳 —— 恢复产物本身就是一份 patch（`updates[].patch`），
    // 一层壳会让「文件里装的是什么」变成要打开两层才知道。
    ...(nextRecord ? { record: nextRecord } : {})
  };
  return {
    ok: true,
    message: `可以退回 ${plan.updates.length} 台`,
    artifact,
    record: nextRecord
  };
}

/** 摘要：命令行与界面共用一句。 */
export function summarizeRestore(plan) {
  if (!plan) return '没有可退回的内容';
  if (!plan.ok) return plan.errors.join('\n');
  const bots = plan.updates.map((u) => u.botId);
  const parts = [`${bots.length} 台可以退回去（${bots.join('、')}）`];
  // 部分退回要单独说，而且要说清是哪些字段 —— 「退回了」和「全退回了」不是一回事。
  for (const k of plan.kept || []) {
    const why = k.why === 'changed-since'
      ? '升级之后你改过，留着现在的'
      : '判不出是不是升级写的，没动';
    parts.push(`${k.botId} 的${describeFields(k.fields)}没退（${why}）`);
  }
  if (plan.skipped.length) parts.push(`${plan.skipped.length} 台退不回去`);
  return parts.join('；');
}
