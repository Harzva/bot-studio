// 发布闸门：这次目录比上一份**少了什么**。
//
// 为什么需要单独一份：`verify` 把目录里留下的每一条都验一遍（摘要、签名、格式），
// 但它看不见「少了什么」—— 一份把 `openbot/writer@1.0.0` 整个删掉的目录，验完照样全绿。
// 而删版本是这套机制里**后果最重、发现最难**的一次手滑：
//   · 已装用户的升级路径突然消失（记录里的那版在目录里没有了）；
//   · 回退到那一版变成不可能（加载器只会说「目录里没有」）；
//   · 它看起来还像一次「干净的发布」。
// 文档里写着「别靠删条目来撤回」（§7），但没有任何代码拦过这一手 —— 这条就是拦它的。
//
// 判据只比「id 与版本号的集合」，不比重签后的摘要、不比重排顺序：
// 那些每天都会变，比它们只会让这道闸门天天响，然后没人看。
//
// 基线**不重跑今天的校验**：它可能是三个月前的目录，按今天的规则（比如后来才加上的
// `issued`）本来就不合格。拿今天的尺子去量昨天发的目录，得到的结论是「上次发布有问题」，
// 而真正要回答的是「这次少了什么」。所以基线只读结构（`entries[].id` / `versions[].version`），
// 结构不对才报错。

/** 把一份目录（原始 JSON 或合并后的视图都行）读成 `id → Map<版本, {at, revoked}>`。 */
function indexById(doc) {
  const entries = doc && Array.isArray(doc.entries) ? doc.entries : [];
  // 撤回名单在**原始目录**里是顶层 `revoked.versions`；合并后的视图还会把它盖到
  // `versions[].revoked` 上。两个来源都认，否则「拿合并视图当基线」会把撤回过的版本
  // 误判成「还能装的那一版被删了」。
  const dead = new Set((doc && doc.revoked && doc.revoked.versions) || []);
  const byId = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
    const versions = new Map();
    for (const version of Array.isArray(entry.versions) ? entry.versions : []) {
      if (!version || typeof version.version !== 'string' || !version.version) continue;
      const at = `${entry.id}@${version.version}`;
      versions.set(version.version, {
        at,
        version: version.version,
        revoked: version.revoked === true || dead.has(at)
      });
    }
    byId.set(entry.id, versions);
  }
  return byId;
}

/** 版本总数（条目下所有版本相加），只用于「10 → 9」这个对照。 */
function countVersions(byId) {
  let total = 0;
  for (const versions of byId.values()) total += versions.size;
  return total;
}

/**
 * 两份目录的差集。
 *
 * 口径（这条是重点，不是实现细节）：
 * **条目整体新增/删除时，它下面的版本不重复出现在 `versions` 里。** 否则「删了一个
 * 组件包」会报成「删了 1 个条目 + 3 个版本」，看起来像删了四件东西 —— 而实际只删了一件，
 * 只是那件东西里装着三个成员。移除侧的清单是给人看「你要为几件事负责」的，不是清单长度。
 *
 * @param {object} before 基线目录（上一份 index.json，原始解析结果即可）
 * @param {object} after  这次要发布的目录
 * @returns {{entries:{removed:string[],added:string[]},
 *            versions:{removed:Array<{at:string,version:string,wasRevoked:boolean}>,added:string[]},
 *            counts:{entries:{before:number,after:number},versions:{before:number,after:number}}}}
 */
export function diffCatalogues(before, after) {
  const from = indexById(before);
  const to = indexById(after);

  const removedEntries = [];
  const addedEntries = [];
  const removedVersions = [];
  const addedVersions = [];

  for (const [id, versions] of from) {
    const next = to.get(id);
    if (!next) {
      removedEntries.push(id);
      continue; // 它的版本已经跟着条目一起没了，不再单独报
    }
    for (const [version, row] of versions) {
      if (!next.has(version)) removedVersions.push({ at: row.at, version: row.version, wasRevoked: row.revoked });
    }
  }
  for (const [id, versions] of to) {
    const prev = from.get(id);
    if (!prev) {
      addedEntries.push(id);
      continue;
    }
    for (const [version] of versions) {
      if (!prev.has(version)) addedVersions.push(`${id}@${version}`);
    }
  }

  // 版本号顺序跟着目录走（不排序）：报告是给发版的人对照自己刚改的那几个文件看的，
  // 重新排序只会让他多花一步去找「我刚加的那个」。
  return {
    entries: { removed: removedEntries, added: addedEntries },
    versions: { removed: removedVersions, added: addedVersions },
    counts: {
      entries: { before: from.size, after: to.size },
      versions: { before: countVersions(from), after: countVersions(to) }
    }
  };
}

/**
 * 有几件东西没了 —— 闸门就判这一个数。
 * 条目和版本分开算，因为它们的最坏后果不同（整个条目没了 ＝ 这个能力从市场里消失；
 * 单版本没了 ＝ 已装用户回不去了），但都算「有东西没了」，都要显式放行。
 */
export function dropsOf(diff) {
  const entries = (diff && diff.entries && diff.entries.removed) || [];
  const versions = (diff && diff.versions && diff.versions.removed) || [];
  return {
    entries: entries.length,
    versions: versions.length,
    // 其中「还能装的那一版被删了」是最严重的一种：它不是下架，是让一条路凭空消失。
    installable: versions.filter((v) => !v.wasRevoked).length,
    total: entries.length + versions.length
  };
}
