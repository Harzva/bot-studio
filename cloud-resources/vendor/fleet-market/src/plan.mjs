// 安装计划：把「点一下装一个组件包」翻译成「具体装哪几个模板的哪个版本」。
//
// 这一层是纯计算，不做任何网络与磁盘动作（取内容由外部注入 loadManifest）。
// 目的是让「装什么、为什么装这个版本、哪一步装不了」在动手之前就能看见并留档。
//
// 不做什么：
// - 不自动降级到「反正有个版本能装」。范围对不上就是 unresolved，让用户看到。
// - 不把多个范围悄悄合成一个。交集为空就报 conflict，并列出每个范围想要什么。
// - 不因为「只差一个」就装半套。任何一个引用解析不了，整个计划 ok=false。
import { compare, maxSatisfying, satisfies, sortDesc, valid } from './semver.mjs';
import { pickVersion, resolveUrl, installableVersions, versionSpecKind, resolveRange } from './registry.mjs';
import { resolveGuidance } from './guidance.mjs';
import { describeAvailability } from './connector.mjs';

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// loadManifest 允许直接返回规范化后的 content，也允许返回 { ok, value } 包装。
// 两种都收，是因为主工程可能用校验器的返回值直接透传；但只认 ok:true，别的不当成功。
function unwrap(loaded) {
  if (loaded && loaded.ok === true && isObj(loaded.value)) return loaded.value;
  return loaded;
}

function describeRange(list) {
  return list.map((x) => `${x.from} 要 ${x.range}`).join('；');
}

// 加载器失败时会给 reason（见 sources.mjs 的契约）：有 reason = 没拿到内容，
// 没有 reason = 内容本身不合格。这两件事的排查方向正相反，说法必须分开 ——
// 把「目录里没有这一版」说成「模板内容有问题」，用户会拿着这句话去查模板格式。
// 判定只写在这里一处：plan 和 update 各写一份迟早一边修好另一边还是旧的。
export function unavailableReason(res) {
  return res && typeof res === 'object' && typeof res.reason === 'string' ? res.reason : '';
}

// 「为什么没拿到」的一句话，用于嵌进 `取不到了（${…}）` 这样的括号里。
// 所以每一条都要能直接塞进括号读得通 —— 别写成一句自带括号的话。
export function whyUnreadable(res) {
  if (!res || typeof res !== 'object') return '没有拿到内容';
  switch (res.reason) {
    case 'revoked': return '已被目录撤回';
    case 'offline-miss': return '离线模式，本地也没有缓存';
    case 'not-in-catalogue': return '目录里已经没有这一版了';
    case 'fetch-failed': {
      // 加载器那句话本身是「取不到 id@版本：HTTP 404」。整句塞进括号会变成
      // 「内容取不到了（取不到 demo/x@1.0.0：HTTP 404）」—— 同一个意思说两遍，
      // 而且把 id@版本 又念了一次（外层已经有版本号）。只留真正的原因。
      const first = Array.isArray(res.errors) ? res.errors.find((e) => typeof e === 'string' && e.trim()) : '';
      const why = String(first || '').replace(/^取不到\s.*?：\s*/, '').trim();
      return why || '网络或地址问题';
    }
    default: {
      const first = Array.isArray(res.errors) ? res.errors.find((e) => typeof e === 'string' && e.trim()) : '';
      return first || '内容取不到';
    }
  }
}

/**
 * 解析依赖并组装安装计划。
 * @param {object} input
 *   input.id             要安装的 id
 *   input.entries        已合并的目录条目（registry.mergeRegistries().entries）
 *   input.loadManifest   async (id, version) => { ok, errors, value } | value
 *   input.openbotVersion 当前应用版本，用于检查 manifest.openbot
 *   input.locale         界面上要显示的语言（可选）；只影响引导层，不影响装什么
 *   input.now            ISO 时间（可选，仅用于计划里的时间戳）
 * @returns {object} 计划
 */
export async function buildPlan(input) {
  const entries = Array.isArray(input && input.entries) ? input.entries : [];
  const load = input && typeof input.loadManifest === 'function' ? input.loadManifest : null;
  const errors = [];
  const warnings = [];
  // 「这一版装不上，因为应用版本不够」单独记下来（见下面 openbot 门禁）。
  const incompatible = [];

  if (!input || !input.id) {
    return { ok: false, errors: ['没有指定要安装的 id'], warnings, steps: [], bots: [], sharedSkills: [], workflow: [], permissions: null, guidance: null };
  }
  if (!load) {
    return { ok: false, errors: ['没有提供 loadManifest，无法读取模板内容'], warnings, steps: [], bots: [], sharedSkills: [], workflow: [], permissions: null, guidance: null };
  }

  const rootEntry = entries.find((e) => e.id === input.id);
  if (!rootEntry) {
    return { ok: false, errors: [`目录里没有 ${input.id}`], warnings, steps: [], bots: [], sharedSkills: [], workflow: [], permissions: null, guidance: null };
  }

  const versionsById = new Map(entries.map((e) => [e.id, e]));

  // 被撤回的版本要点名说出来：用户看到的「装 1.0.0」和目录首页的「最新 1.1.0」不一致时，
  // 不解释就等于让他以为装错了版本。
  const revokedOf = (entry) => (entry && Array.isArray(entry.versions) ? entry.versions : [])
    .filter((v) => v && v.revoked === true).map((v) => v.version);

  const rootRevoked = revokedOf(rootEntry);
  // 「这一版被撤回 / 被应用版本挡住，所以装的是低一版」——根条目和组件包成员两处共用一份措辞：
  // 同一句话写两遍，迟早一处改了一处没改。
  const revokedNote = (who, dead, pickedVersion, tail) =>
    `${who}：${dead.join('、')} 已被目录撤回，${tail} ${pickedVersion}`;

  // forceVersion 用于升级：要装的就是已记录的那个目标版本，不能再按「最新」挑一次。
  // 显式指定的版本即使被撤回也不改选 —— 那是调用方明确要的，改选等于替他做决定；
  // 但要在取内容之前就拒掉，别让他先下载再看到「已撤回」。
  //
  // 这里也认范围（`--to=^1.0.0`）：与 upgrade/rollback 用同一份 `resolveRange`，
  // 两边各写一套「范围里挑哪一个」，迟早一边挑最高、一边挑最新，而没人说得清为什么。
  let rootVersion;
  let versionChoice = { kind: input.forceVersion ? 'explicit' : 'latest', spec: null, resolved: null, matched: [] };
  // 点名要**某一版**（`--to=1.2.0`）时后面不许换版；给的是范围就允许在范围内换 ——
  // 范围本来就说的是「这些里随便哪一版」。
  let pinnedExact = false;
  // 范围规则本身也要留着：后面「换了一版」的提示要说清是「按范围只到这一版」还是「装能装的最高一版」。
  let rangeSpec = null;
  let rangeMatched = null;
  let rangeRevoked = [];
  if (input.forceVersion) {
    const spec = String(input.forceVersion).trim();
    const kind = versionSpecKind(spec);
    if (kind === 'invalid') {
      return {
        ok: false,
        errors: [`--to=${spec} 我看不出是版本还是范围：给完整版本（1.2.0），或范围（^1.0.0 / ~1.2.0 / ">=1.1.0 <2.0.0" / *）`],
        warnings, steps: [], bots: [], sharedSkills: [], workflow: [], permissions: null, guidance: null
      };
    }
    if (kind === 'exact') {
      rootVersion = rootEntry.versions.find((v) => v.version === spec) || null;
      versionChoice = { kind: 'explicit', spec, resolved: spec, matched: [spec] };
      pinnedExact = true;
    } else {
      const r = resolveRange(rootEntry, spec);
      if (!r.version) {
        const why = r.revokedMatched.length ? `（其中 ${r.revokedMatched.join('、')} 满足这个范围，但已被目录撤回）` : '';
        return {
          ok: false,
          errors: [`${input.id} 没有任何可安装的版本满足 ${spec}${why}；目录里能装的是 ${r.available.join('、') || '（没有）'}`],
          warnings, steps: [], bots: [], sharedSkills: [], workflow: [], permissions: null, guidance: null
        };
      }
      rootVersion = rootEntry.versions.find((v) => v.version === r.version) || null;
      versionChoice = { kind: 'range', spec, resolved: r.version, matched: r.matched };
      rangeSpec = spec;
      rangeMatched = r.matched;
      rangeRevoked = r.revokedMatched;
      // 「按范围选了哪一版」**不在这里说**：下面可能因为应用版本再往下降一版，
      // 现在说出去的那句到时候就是假的（写着选了 1.2.0、实际装 1.0.1）。
      // 统一在版本定下来之后用 rangeChoiceNote 说。
    }
  } else {
    rootVersion = pickVersion(rootEntry, '*');
  }

  /** 「范围落成哪一版」——选了哪一版、为什么不是更高那版，一句话说完。 */
  let rangeNoteEmitted = false;
  const rangeChoiceNote = (version, blocked) => {
    rangeNoteEmitted = true;
    const bad = Array.isArray(blocked) ? blocked : [];
    if (bad.length) return `${input.id}：按范围 ${rangeSpec} 选了 ${version}（${describeBlocked(bad, input.id)}，跑不了）`;
    const others = (rangeMatched || []).filter((v) => v !== version);
    const skipped = rangeRevoked.length ? `；${rangeRevoked.join('、')} 也满足这个范围，但已被目录撤回` : '';
    return `按范围 ${rangeSpec} 选了 ${version}`
      + (others.length ? `（范围内还有 ${others.join('、')}，都比它低）` : '') + skipped;
  };
  if (rootVersion && rootVersion.revoked === true) {
    const alive = rootEntry.versions.filter((v) => v.revoked !== true).map((v) => v.version);
    return {
      ok: false,
      errors: [`${input.id}@${rootVersion.version} 已被目录撤回（下架），不能安装`
        + (alive.length ? `；目录里还能装的版本：${alive.join('、')}` : '；这个模板已经没有可安装的版本')],
      warnings, steps: [], bots: [], sharedSkills: [], workflow: [], permissions: null, guidance: null
    };
  }
  if (!rootVersion) {
    const all = (rootEntry.versions || []).map((v) => v.version);
    return {
      ok: false,
      errors: [input.forceVersion
        ? `${input.id} 没有 ${input.forceVersion} 这个版本`
        : (all.length && rootRevoked.length === all.length
          ? `${input.id} 的所有版本（${all.join('、')}）都已被目录撤回，没有可安装的版本`
          : `${input.id} 没有任何可用版本`)],
      warnings, steps: [], bots: [], sharedSkills: [], workflow: [], permissions: null, guidance: null
    };
  }
  // 挑出版本之后、取内容之前：确认这一版**在你的 OpenBot 上跑得了**。
  // `openbot` 写在内容里、目录不知道，所以只能读出来 —— 也正因如此，
  // 「目录里最高的是谁」和「我会装哪一版」在这里第二次分开（第一次是被撤回）。
  // 不分开的表现：用户明明能装上低一版，却被告知「装不了」；或者清单写着 1.1.0、点下去就报错。
  //
  // 只能**往下**试：换版本只解决「应用太旧」，内容坏了 / 目录里没有 / 摘要对不上，换哪版都一样坏。
  //
  // 「往下」这件事由候选池自己保证 —— 池子里全部是「≤ 已经挑中的那一版」的版本
  // （默认最新时池子是全部可装版本，那时「挑中的」就是最高的那个；给了范围时是范围匹配到的那些，
  // 挑中的就是范围里最高的）。所以这里不再筛一遍：筛了也永远为真，反而让人以为它在防护什么。
  // 升级 / 回退那一侧不一样：那边的池子是「目录里可装的」，必须显式按方向筛（见 update.mjs）。
  if (!pinnedExact) {
    const pool = rangeMatched || installableVersions(rootEntry).map((v) => v.version);
    const cands = sortDesc(pool.filter(valid));
    if (cands.length > 0) {
      const picked = await buildFirstInstallable(input, cands);
      if (picked.plan) {
        const plan = picked.plan;
        // 这份计划是借 `forceVersion` 建出来的，`versionChoice` 会被记成「点名要的」。
        // 换成外层真正用的那条规则：`kind` 说「用户要的是什么」（最新 / 范围内挑），
        // `blocked` 说「这条规则跳过了谁」，两者分开，界面才不用再猜。
        plan.versionChoice = picked.blocked.length
          ? { ...versionChoice, resolved: picked.version, blocked: picked.blocked }
          : { ...versionChoice };
        // 根条目自己也是模板时，它的 step 就是「这台机器人」——把同一批跳过记录也挂上去，
        // 界面才能只用一条路径回答「这台为什么不是 1.1.0」：读 `steps[].blocked`。
        // 否则模板根要去 `versionChoice.blocked` 找、组件包成员要去 `steps` 找，界面得按 kind 分叉，
        // 而分叉写错的那一支不会有任何报错，只会静默地少显示一句原因。
        // 数据是同一份（都来自 `picked.blocked`），copy 一份是为了别让两边共享可变数组。
        if (picked.version && picked.blocked.length) {
          const rootStep = Array.isArray(plan.steps) ? plan.steps.find((s) => s.id === input.id) : null;
          if (rootStep) {
            rootStep.blocked = picked.blocked.map((b) => ({
              version: b.version,
              blockedBy: (b.blockedBy || []).map((x) => ({ ...x }))
            }));
          }
        }
        if (picked.version) {
          if (rangeSpec) {
            plan.warnings.unshift(rangeChoiceNote(picked.version, picked.blocked));
          } else if (picked.blocked.length) {
            plan.warnings.unshift(`${input.id}：${describeBlocked(picked.blocked, input.id)}，所以装的是能装的最高一版 ${picked.version}`);
          }
          if (rootRevoked.length) {
            // 撤回那条也补回去：walk 内部走的是 forceVersion，那条提示只在非 forceVersion 时才发。
            // 放最前面 —— 它解释的是「为什么装的不等于目录首页写的最高版」，比成员包的提示更该先读到。
            plan.warnings.unshift(revokedNote(input.id, rootRevoked, picked.version, '这次装'));
          }
        } else if (picked.blocked.length) {
          // 没落到任何版本（半路遇上换版也救不了的错）。也要说清更早那几个为什么被跳过，
          // 否则用户会问「我要的是最新，怎么跑去读 1.1.0 了」。
          plan.warnings.unshift(`${input.id}：更高的版本先被挡住了（${describeBlocked(picked.blocked, input.id)}）`);
        }
        return plan;
      }
      // 每一版都被应用版本挡住：不能只说「最新那版不行」——用户会以为整个模板坏了。
      if (picked.exhausted) {
        const tried = picked.blocked.map((b) => b.version).join('、');
        // 挡住的是组件包里的成员时，「组件包的版本一个也用不了」也不成立 ——
        // 包本身没毛病，是它要的人跑不起来。两种情形一句话说完会指向错误的排查方向。
        const byMember = picked.blocked.some((b) => (b.blockedBy || []).some((x) => x.id !== input.id));
        const what = byMember ? '里的成员' : (rangeSpec ? `范围 ${rangeSpec} 里能装的版本` : '目录里能装的版本');
        const tail = byMember ? `（试过组件包 ${tried}）` : `（试过 ${tried}）`;
        return {
          ok: false,
          errors: [`${input.id} ${what}一个也用不了：${describeBlocked(picked.blocked, input.id)}${tail}；先更新 OpenBot 再来装`],
          incompatible: picked.blocked.flatMap((b) => b.blockedBy || []),
          versionChoice: { ...versionChoice, resolved: null, blocked: picked.blocked },
          warnings, steps: [], bots: [], sharedSkills: [], workflow: [], permissions: null, guidance: null
        };
      }
      // walk 既没挑出方案、也不是「全被挡住」：不该发生。与其返回 null 让调用方去猜，不如说清楚。
      return {
        ok: false,
        errors: [`${input.id}：挑不出可安装的版本，也没有一版因为应用版本被挡住（内部状态异常）`],
        warnings, steps: [], bots: [], sharedSkills: [], workflow: [], permissions: null, guidance: null
      };
    }
  }

  // 这里不再单独发「跳过了被撤回的版本」：默认最新与范围这两条来源都已经在挑版本时各说过一次
  // （撤回那条在 walk 里 unshift，范围那条由 rangeChoiceNote 带上 `也满足这个范围，但已被目录撤回`）。
  // 同一件事说三遍，读的人只会开始略过。
  //
  // 下面这句是**兜底**，正常走不到：能给范围的 `resolveRange` 只返回合法版本号，所以
  // `cands` 不会是空的。留着是因为「范围必须落成一句『选了哪一版』」是硬要求，
  // 哪天上游改成可能返回认不出的版本号，这里宁可补一句，也不要让提示静默消失。
  if (rangeSpec && !rangeNoteEmitted) {
    warnings.push(rangeChoiceNote(rootVersion.version, []));
  }

  const rootManifest = unwrap(await load(input.id, rootVersion.version));
  if (!rootManifest || rootManifest.ok === false) {
    // 有 reason 的都直接说加载器那句话：撤回（内容正常，只是不让装）、离线缺缓存
    // （内容可能好得很，只是本机没存过）、目录里没有这一版、取不到（404/断网）。
    // 混成「内容有问题」会让人去找发布者对质，而真正该做的可能是联网或换个版本。
    if (unavailableReason(rootManifest)) {
      return { ok: false, errors: [rootManifest.errors.join('；')], warnings, steps: [], bots: [], sharedSkills: [], workflow: [], permissions: null, guidance: null };
    }
    const detail = rootManifest && Array.isArray(rootManifest.errors) ? rootManifest.errors.join('；') : '内容无法解析';
    return { ok: false, errors: [`${input.id}@${rootVersion.version} 的模板内容有问题：${detail}`], warnings, steps: [], bots: [], sharedSkills: [], workflow: [], permissions: null, guidance: null };
  }

  // 连接器不是机器人。这条要在组装计划**之前**挡：再往下走，它没有 bot、没有 skills，
  // 会得到一个「0 个机器人、ok=true」的计划 —— 界面上就是「装好了，里面什么都没有」。
  // 措辞要能指路（去哪儿填凭据），而不是「清单格式错误」那种把人送去查文档的话。
  if (rootManifest.kind === 'connector') {
    return {
      ok: false,
      errors: [`${input.id} 是连接器（连 ${rootManifest.service}），不是机器人，不能装进实例。${describeAvailability(rootManifest.availability)} —— 凭据在「连接」页填，由 bot 通过宿主调用它`],
      warnings,
      steps: [],
      bots: [],
      sharedSkills: [],
      workflow: [],
      permissions: null,
      guidance: null
    };
  }

  // 组装待解析的引用：根自己是 template 就是一条，是 bundle 就是它 templates 里的每一条。
  const refs = [];
  if (rootManifest.kind === 'template') {
    refs.push({ id: input.id, range: rootVersion.version, role: 'lead', instanceName: '', from: input.id });
  } else {
    for (const t of rootManifest.templates || []) {
      refs.push({ ...t, from: input.id });
    }
  }

  // 同一 id 被多处引用时合并范围，只有一个版本能同时满足才继续。
  const byId = new Map();
  for (const ref of refs) {
    if (!byId.has(ref.id)) byId.set(ref.id, []);
    byId.get(ref.id).push(ref);
  }

  const steps = [];
  const bots = [];
  const sharedSkills = [];
  const permissionUnion = { tools: false, container: false, screen: false };

  for (const [id, list] of byId) {
    const entry = versionsById.get(id);
    if (!entry) {
      errors.push(`缺少依赖 ${id}（${describeRange(list)}）`);
      continue;
    }
    if (entry.kind !== 'template') {
      // 两种非模板都可能是被引用的：组件包（嵌套）与连接器（不是机器人）。
      // 一律说「是组件包」会把连接器指错方向 —— 用户会去找「为什么不让我嵌套」。
      errors.push(entry.kind === 'connector'
        ? `${id} 是连接器，不是机器人，不能作为组件包的成员（${describeRange(list)}）`
        : `${id} 是组件包，不能作为组件包内的成员（${describeRange(list)}）`);
      continue;
    }
    // 成员也要跳过被撤回的版本：一个组件包引用了 ^1.0.0，而 1.2.0 刚被撤回，
    // 整包就因为这一张卡装不上 —— 而 1.1.0 完全可用。撤回的是「那一版」，不是这个模板。
    const alive = installableVersions(entry);
    const versions = alive.map((v) => v.version);
    const allRanges = [...new Set(list.map((r) => r.range))];
    const candidates = versions.filter((v) => allRanges.every((r) => satisfies(v, r)));
    if (candidates.length === 0) {
      const dead = revokedOf(entry);
      const all = (entry.versions || []).map((v) => v.version);
      if (all.length && dead.length === all.length) {
        errors.push(`${id} 的所有版本（${all.join('、')}）都已被目录撤回，组件包里这一项装不了（${describeRange(list)}）`);
        continue;
      }
      const detail = allRanges.map((r) => {
        const best = maxSatisfying(versions, r);
        return `${r} → ${best ? `最高只能到 ${best}` : '没有可用版本'}`;
      }).join('；');
      errors.push(`版本冲突 ${id}：${describeRange(list)}；${detail}`);
      continue;
    }
    // 成员也要能往下退一版 —— 和根条目是同一条规则，不是两套。
    // 包里的 range 说的是「这些里随便哪一版」，而「这一版在你这台机器上跑不跑得了」只有把内容
    // 读出来才知道（`openbot` 写在内容里）。不退的结果：成员 1.1.0 要 0.0.14、你有 0.0.12，
    // 而成员 1.0.0 明明能跑，整个组件包却报「一个也用不了」—— 用户原始要的就是「一次装好几个」。
    //
    // 只因为**应用版本**往下退：内容坏了 / 目录里没有 / 摘要对不上，换哪一版都一样坏，
    // 继续退就是把作者的坏版本悄悄盖起来。候选池来自 `candidates`，所以范围不会被突破
    // ——包里钉死 1.1.0 就只有一条候选，作者说什么就是什么。
    const pinned = { version: null };
    let pinnedEntry = null;
    let loaded = null;
    const memberBlocked = [];
    for (const v of sortDesc(candidates)) {
      const thisLoaded = unwrap(await load(id, v));
      if (!thisLoaded || thisLoaded.ok === false) {
        if (unavailableReason(thisLoaded)) {
          errors.push(thisLoaded.errors.join('；'));
        } else {
          const detail = thisLoaded && Array.isArray(thisLoaded.errors) ? thisLoaded.errors.join('；') : '内容无法解析';
          errors.push(`${id}@${v} 的模板内容有问题：${detail}`);
        }
        break;
      }
      if (thisLoaded.kind !== 'template') {
        errors.push(`${id}@${v} 不是模板（kind=${thisLoaded.kind}）`);
        break;
      }
      // 应用版本门禁：模板声明了 openbot 范围就必须满足，不满足不装 —— 但可以换低一版。
      if (thisLoaded.openbot && thisLoaded.openbot !== '*' && input.openbotVersion
        && !satisfies(input.openbotVersion, thisLoaded.openbot)) {
        memberBlocked.push({
          version: v,
          blockedBy: [{ id, version: v, need: String(thisLoaded.openbot), have: String(input.openbotVersion) }]
        });
        continue;
      }
      pinned.version = v;
      pinnedEntry = entry.versions.find((x) => x.version === v) || null;
      loaded = thisLoaded;
      break;
    }

    if (!pinned.version) {
      // 全被应用版本挡住才记 `incompatible`：换的是**应用**版本能解决的原因，
      // 上层（升级 / 安装）据此再往更低的根版本试一次。
      for (const b of memberBlocked) incompatible.push(...b.blockedBy);
      if (memberBlocked.length) {
        errors.push(id === input.id
          // 根条目自己就是模板时，这个版本号就是它的版本号，沿用原来那句
          ? memberBlocked.map((b) => `${id}@${b.version} 要求 OpenBot ${b.blockedBy[0].need}，当前 ${b.blockedBy[0].have}`).join('；')
          // 组件包里的成员：说成「组件包 1.0.0 要求 OpenBot >=0.0.14」就错了，那句要求不在包上
          : `${id}：${describeBlocked(memberBlocked, id)}，组件包里没有能跑起来的版本`);
      }
      continue;
    }

    const version = pinned.version;
    const skipped = revokedOf(entry);
    // 根自己是 template 时它也在这张表里（refs 只有一条，range 就是钉住的那一版），
    // 上面已经用「这次装」说过一次了 —— 再补一句「组件包里用的是」既重复、又不成立：
    // 单装一个模板时，根本没有组件包。
    if (skipped.length && id !== input.id) {
      warnings.push(revokedNote(id, skipped, version, '组件包里用的是'));
    }
    // 退了一版要说出来，否则用户看到「装 1.0.0」会以为包里就是这一版。
    // 单装一个模板时没有「组件包」这回事，措辞跟着走（这种情形现在走不到，留着是为了别写死一句假话）。
    if (memberBlocked.length) {
      warnings.push(`${id}：${describeBlocked(memberBlocked, id)}，${id === input.id ? '这次用的是' : '组件包里用的是'} ${version}`);
    }

    steps.push({
      id,
      version,
      kind: 'template',
      role: list.some((r) => r.role === 'lead') ? 'lead' : 'member',
      // 安装前要把来源念出来，所以这里给绝对地址；解析不了就保留原值并在 warnings 里说。
      url: pinnedEntry ? (resolveUrl(pinnedEntry.sourceBase || input.baseUrl || '', pinnedEntry.url) || pinnedEntry.url) : '',
      integrity: pinnedEntry ? pinnedEntry.integrity : '',
      // 这份内容是不是官方的 —— 一个字段，不是一句提醒。
      // 以前这件事只活在 `⚠ demo/x 来自非官方源（…），按 --allow-community 继续` 那句话里，
      // 而那句话只给人看（`--json` 之后改走 stderr）。能把它搬走的前提是它先成为事实：
      // 级别本来就在目录条目上（`entry.trust`，由签名能不能用内置公钥验过决定），原样带出来。
      // 二元映射与闸门同一条规则：不是官方就是社区 —— 要装就得 --allow-community。
      trust: entry.trust === 'official' ? 'official' : 'community',
      requiredBy: [...new Set(list.map((r) => r.from))],
      // 这个条目**自己被跳过的版本**：只有「应用版本不够」会走到这里，所以每条都带 blockedBy。
      // 为什么必须有这个字段：上一条 warning 已经说了一遍，但那是一句话 —— 界面要标「这台停在
      // 1.0.0」只能去正则捞它，或者拿 `bots[].templateVersion` 跟目录最高版比，而后者会误判
      // （低一版可能只是包里的范围不允许，那是作者的决定，不是「跑不了」）。两种猜法都不该由界面来做。
      //
      // 为什么挂在 steps 上而不是 bots 上：bots 是要交给 fleet 的**用户内容**，fleet 导入只挑它
      // 认识的字段，多塞一个键就是静默丢掉 —— 市场自己的「装什么」清单才是它该待的地方。
      //
      // 恒为数组（没有跳过就是 `[]`）：可选的同名字段会让界面写成 `if (step.blocked)`，
      // 而空数组在三种写法里只有一种判得对。
      blocked: memberBlocked.map((b) => ({
        version: b.version,
        blockedBy: (b.blockedBy || []).map((x) => ({ ...x }))
      }))
    });

    const instanceName = (list.find((r) => r.instanceName) || {}).instanceName || '';
    bots.push({
      templateId: id,
      templateVersion: version,
      role: list.some((r) => r.role === 'lead') ? 'lead' : 'member',
      instanceName,
      ...loaded.bot
    });
    // 每个 bot 自带的技能卡留在自己身上（安装时进 bot.skills）。
    // 不要把成员技能卡汇总成「共享技能卡」—— 那是另一个层级，
    // 汇总后主脑会看到下属的专职技能卡，人设边界会被稀释。
    if (loaded.permissions) {
      for (const key of ['tools', 'container', 'screen']) {
        if (loaded.permissions[key] === true) permissionUnion[key] = true;
      }
    }
  }

  // 根 manifest 自己的权限声明也要算进来（bundle 可能整体声明）。
  if (rootManifest.permissions) {
    for (const key of ['tools', 'container', 'screen']) {
      if (rootManifest.permissions[key] === true) permissionUnion[key] = true;
    }
  }
  for (const skill of rootManifest.sharedSkills || []) sharedSkills.push({ ...skill, from: input.id });

  // 来源与验证状态：这些不是错误，但界面必须显示，所以放进 warnings 而不是静默。
  const rootTrust = rootEntry.trust || 'community';
  if (rootTrust !== 'official') warnings.push(`${input.id} 来自社区目录（${(rootEntry.sources || []).map((s) => s.name).join('、') || '未知来源'}），不是官方验证过的模板`);
  if (rootEntry.verified !== true) warnings.push(`${input.id} 未标记为已验证；装之前请先看人设与权限`);

  // 成员也要报来源：一个官方组件包引用社区模板时，用户看到的「装 3 个机器人」
  // 里可能有 1 个来自别处。只看根条目会漏掉这件事。
  const foreign = [];
  for (const step of steps) {
    const entry = versionsById.get(step.id);
    if (!entry || step.id === input.id) continue;
    const where = (entry.sources || []).map((s) => s.name).join('、') || '未知来源';
    if ((entry.trust || 'community') !== 'official') foreign.push(`${step.id}（${where}）`);
    else if (entry.verified !== true) foreign.push(`${step.id}（${where}，未标记已验证）`);
  }
  if (foreign.length) warnings.push(`组件包里这些成员不是官方验证过的：${foreign.join('；')}`);
  let permissionNotice = null;
  if (permissionUnion.tools || permissionUnion.container || permissionUnion.screen) {
    const asked = ['tools', 'container', 'screen'].filter((k) => permissionUnion[k]);
    permissionNotice = `这套模板声明需要 ${asked.join(' / ')}；安装**不会**授予这些权限，装完仍需你单独确认`;
    warnings.push(permissionNotice);
  }

  const uniqueSkills = [];
  const seenSkill = new Set();
  for (const s of sharedSkills) {
    const key = `${s.name}\u0000${s.desc}`;
    if (seenSkill.has(key)) continue;
    seenSkill.add(key);
    uniqueSkills.push(s);
  }

  // lead 排在最前：界面第一眼要看到「装完先跟谁说话」。
  bots.sort((a, b) => (a.role === b.role ? 0 : a.role === 'lead' ? -1 : 1));

  return {
    ok: errors.length === 0,
    // ok=false 但 bots 非空 = 部分解析成功。这是**诊断视图**，不是可安装结果：
    // 界面可以显示「这三个能装、那个装不了」，但 materialize 会整体拒绝，不会装半套。
    partial: errors.length > 0 && bots.length > 0,
    id: input.id,
    kind: rootManifest.kind,
    rootVersion: rootVersion.version,
    // 这一版是怎么定下来的（最新 / 点名 / 范围里挑的）。界面要能回答
    // 「我给了 ^1.0.0，你怎么挑了 1.2.0」——答案必须来自计划，不能靠界面自己再算一遍。
    versionChoice,
    builtAt: input.now || new Date().toISOString(),
    errors,
    warnings,
    // 空数组＝不是应用版本的问题（含全部成功）。调用方据此决定「要不要往下找一个能装的版本」。
    incompatible,
    steps,
    bots,
    sharedSkills: uniqueSkills,
    workflow: rootManifest.workflow || [],
    permissions: permissionUnion,
    // 引导层只取**根条目**那一块：组件包装完之后用户是先跟主入口说话，
    // 一次弹四个欢迎语是噪音。成员自己的引导层留在各自模板里，详情页按成员看。
    // 语言不匹配不写成 warnings —— 它不影响能不能装，写成警告会把它变成第二条「装不了」。
    guidance: resolveGuidance(rootManifest, input.locale),
    // 单独给一份，升级流程要把它和自己的权限变化提示去重（不靠匹配文案）。
    permissionNotice,
    integrity: { root: rootVersion.integrity }
  };
}

/** 计划的可读摘要：CLI 与界面共用一份措辞，避免两处说法不一致。 */
export function summarizePlan(plan) {
  if (!plan) return '没有计划';
  if (!plan.ok) return `装不了：${plan.errors.join('；')}`;
  const lead = plan.bots.find((b) => b.role === 'lead');
  const members = plan.bots.filter((b) => b.role !== 'lead');
  const head = `将安装 ${plan.bots.length} 个机器人` + (lead ? `，主入口是「${lead.name}」` : '');
  const rest = members.map((b) => b.name).join('、');
  return rest ? `${head}；同时安装 ${rest}` : head;
}

/** 计划里引用了哪些模板（用于「安装前展示来源」）。 */
export function planSources(plan) {
  if (!isObj(plan) || !Array.isArray(plan.steps)) return [];
  return plan.steps.map((s) => ({ id: s.id, version: s.version, url: s.url }));
}

/**
 * 在候选版本里找出**当前这个 OpenBot 真能装**的最高一版。
 *
 * 为什么不能只看目录：`openbot` 写在内容里，目录里只有版本号/地址/摘要 ——
 * 所以「这一版跑不跑得了」只能把内容读出来才知道。代价是可能多读几份内容，
 * 而且只在**最高的那版真装不上**时才会往下走，正常情况仍然只读一次。
 *
 * 只往下的原因：换一版只会让「应用版本不够」这一个原因消失。
 * 内容坏了、目录里没这个版本、摘要对不上 —— 换哪一版都一样坏，必须原样报出去，
 * 所以这里只在 `incompatible` 非空（＝确实是应用版本不够）时继续。
 *
 * @param {object} input       与 buildPlan 相同（forceVersion 会被忽略）
 * @param {string[]} candidates 候选版本，高到低，已排除被撤回的
 * @returns {{plan, version, blocked} | {plan: null, blocked, exhausted: true}}
 *   `plan` 非空但 `version` 为空 = 撞上「换版也救不了」的错（内容坏了 / 摘要对不上），
 *   停在出错的那一版上，把它的错误原样交出去；`blocked` 里是更早被应用版本挡掉的那些。
 */
export async function buildFirstInstallable(input, candidates) {
  const blocked = [];
  const list = Array.isArray(candidates) ? candidates : [];
  for (const version of list) {
    const plan = await buildPlan({ ...input, forceVersion: version });
    if (plan.ok) return { plan, version, blocked };
    const bad = Array.isArray(plan.incompatible) ? plan.incompatible : [];
    // 不是「应用版本不够」就停：`continue` 会静悄悄降到更低的版本，
    // 用户以为装上了新版，作者的坏版本也永远没人报出来。
    if (bad.length === 0) return { plan, version: null, blocked };
    blocked.push({ version, blockedBy: bad });
  }
  return { plan: null, version: null, blocked, exhausted: true };
}

/**
 * 「这一版要 OpenBot ≥X，你这儿是 Y」—— 一句话，CLI / 界面 / 摘要共用。
 *
 * 第二个参数是「这些 blocked 说的是谁」，**必填**：`blocked[].version` 是那个 id 的版本号，
 * 而挡住它的东西（`blockedBy[]`）可能不属于同一个 id —— 组件包 1.0.0 装不了，常常是因为
 * 包里的 `demo/member@1.1.0` 跑不了。这时把它写成「1.0.0 要求 OpenBot >=0.0.14」是假的：
 * 这句话不在 1.0.0 的清单里，用户照着去翻只会白找一场。默认值会让人忘了传，所以不给默认值。
 */
export function describeBlocked(blocked, id) {
  return (Array.isArray(blocked) ? blocked : []).map((b) => {
    const list = Array.isArray(b.blockedBy) ? b.blockedBy : [];
    const first = list[0] || {};
    // blockedBy 里的 id 和这个条目不同 ⇒ 卡住的是那个 id 的那一版，点名它。
    const subject = first.id && first.id !== id ? `${first.id}@${first.version}` : `${b.version}`;
    // 去重只能按 `id@版本` 精确去：按 `id@` 前缀去会把「同一个模板的另一版」也吞掉 ——
    // 组件包里同一个成员 1.1.0 和 1.0.0 都要求更高的应用版本时，那是两条事实，不是重复。
    const more = [...new Set(list.slice(1).map((x) => `${x.id}@${x.version}`))]
      .filter((x) => x !== `${first.id}@${first.version}`);
    return `${subject} 要求 OpenBot ${first.need}（当前 ${first.have}${more.length ? `；还有 ${more.join('、')} 也要更高的版本` : ''}）`;
  }).join('；');
}
