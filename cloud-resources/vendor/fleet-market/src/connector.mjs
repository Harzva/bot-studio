// 连接器（kind: connector）：市场里第三类条目 —— 不是装进实例的机器人，也不是组件包，
// 而是「让机器人拿到某个外部服务的能力」。
//
// 为什么要有这一类，以及它和模板的关系：
//   · 模板决定「这个 bot 是谁、怎么做事」；连接器决定「它能看到外面的什么」。
//     把 Notion 做成一个人设模板，等于让每个用 Notion 的人各抄一遍人设 —— 那是两件事。
//   · **连接器不进实例、不授予任何权限**。它只描述「要什么凭据、连哪个域名、能做什么」，
//     真拿凭据去调的那一步在宿主（桌面端）那一侧，由用户当场确认。市场探针仅在服务内存短期缓存访问令牌，不落盘或授予 Bot。
//   · 所以 `plan` / `install` 必须**拒绝**把它当成机器人装进去 —— 一个没有 persona 的
//     「机器人」会在实例里变成一台点不动的空壳，而错误现场看起来像「装成功了」。
//
// 「能不能连」分类是这一类条目最要紧的字段（availability）：
//   api           有公开 API，给个令牌就能用（Notion、Readwise、RSS）
//   oauth-app     有 API，但你得先在对方平台登记一个应用拿 appid/secret（公众号、飞书）
//   no-public-api 没有公开接口，只能导出/剪藏（微信读书、小红书）
// 混成一句「都支持」，用户会拿着一个假的入口去试，然后不知道错在哪一步。
//
// 注意：这里刻意不写 `token` / `secret` / `password` 这类**键名** —— 清单校验有一条
// 递归禁令（manifest.mjs 的 FORBIDDEN_KEY），任何一层出现这些键就整份拒收。
// 凭据在清单里只以「字段声明」（key/label/sensitive）的形式存在，值永远不写进清单。

export const CONNECTOR_SCHEMA = 'openbot.connector/1';

export const CATEGORIES = Object.freeze({
  notes: '笔记与文档',
  mail: '邮箱',
  publish: '自媒体与发布',
  reading: '阅读与订阅',
  office: '办公与协作'
});

export const AVAILABILITY = Object.freeze({
  api: '有公开接口：填凭据就能连',
  'oauth-app': '要先在对方平台登记应用，再填 appid/secret',
  // 邮箱、日历这类：凭证是真的、能做的事也是真的，但它是 IMAP/SMTP/CalDAV，
  // 不是 HTTP 接口 —— 探针发不出去。混进 api 会让「测试连接」永远失败，
  // 而失败原因跟用户填的授权码毫无关系。
  protocol: '有标准协议（IMAP / SMTP / CalDAV / WebDAV），不是 HTTP 接口',
  // 这一档的措辞是给**用户**看的（市场页、连接页、CLI 报错都用它），
  // 所以只陈述事实，不带「别在这里装样子」这类话 —— 那句话是给写条目的人看的，
  // 混进界面就成了对用户的指责。对内的那段约束在下面 validateConnector 里。
  'no-public-api': '没有公开接口：只能手动导出或剪贴，连不上'
});

const AUTH_TYPES = new Set(['none', 'bearer', 'header', 'basic', 'oauth2']);
const VERBS = new Set(['read', 'write']);
const FIELD_KEY = /^[a-z][a-zA-Z0-9_]{0,31}$/;
const ACTION_ID = /^[a-z][a-z0-9-]{0,31}$/;
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim().length > 0;

// 探针地址：只认 https；回环地址允许 http（自建服务与测试用），别的 http 一律拒 ——
// 明文把凭据发出去这件事，不该只是文档里的一句提醒。
export function isProbeUrl(value) {
  if (typeof value !== 'string') return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
}

function checkFields(input, path, errors) {
  if (!Array.isArray(input) || input.length === 0) {
    errors.push(`${path}：至少要声明一个凭据字段（没有凭据就不用做连接器，做成模板里的能力说明即可）`);
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const [index, field] of input.entries()) {
    const at = `${path}[${index}]`;
    if (!isObj(field)) { errors.push(`${at}：必须是对象`); continue; }
    for (const key of Object.keys(field)) {
      if (!['key', 'label', 'sensitive', 'hint', 'placeholder'].includes(key)) errors.push(`${at}.${key}：未知字段`);
    }
    if (!isText(field.key) || !FIELD_KEY.test(field.key)) { errors.push(`${at}.key：只能是小写字母开头的标识（如 apiKey）`); continue; }
    if (seen.has(field.key)) { errors.push(`${at}.key：${field.key} 重复了`); continue; }
    seen.add(field.key);
    if (!isText(field.label)) { errors.push(`${at}.label：必须写清这个字段是什么（用户只看到这一行）`); continue; }
    if (field.sensitive !== undefined && typeof field.sensitive !== 'boolean') errors.push(`${at}.sensitive：必须是布尔值`);
    out.push({
      key: field.key,
      label: field.label.trim(),
      // sensitive 决定界面上是 password 框、以及日志/回显里要不要打码。默认按敏感处理：
      // 猜错一边的代价不对称 —— 把不敏感的当敏感只是难看，反过来是泄漏。
      sensitive: field.sensitive !== false,
      hint: isText(field.hint) ? field.hint.trim() : '',
      placeholder: isText(field.placeholder) ? field.placeholder : ''
    });
  }
  return out;
}

function checkProbe(input, path, errors) {
  if (input === undefined) return null;
  if (!isObj(input)) { errors.push(`${path}：必须是对象`); return null; }
  for (const key of Object.keys(input)) {
    if (!['url', 'method', 'expect', 'headers', 'labelPath'].includes(key)) errors.push(`${path}.${key}：未知字段`);
  }
  if (!isProbeUrl(input.url)) {
    errors.push(`${path}.url：必须是 https（自建服务/回环才允许 http）`);
    return null;
  }
  const method = input.method === undefined ? 'GET' : String(input.method).toUpperCase();
  if (!['GET', 'POST'].includes(method)) { errors.push(`${path}.method：只支持 GET 或 POST`); return null; }
  const expect = input.expect === undefined ? [200] : input.expect;
  if (!Array.isArray(expect) || expect.length === 0 || expect.some((code) => !Number.isInteger(code) || code < 100 || code > 599)) {
    errors.push(`${path}.expect：必须是 HTTP 状态码数组`);
    return null;
  }
  const headers = {};
  if (input.headers !== undefined) {
    if (!isObj(input.headers)) { errors.push(`${path}.headers：必须是对象`); return null; }
    for (const [name, value] of Object.entries(input.headers)) {
      if (!/^[A-Za-z0-9-]{1,40}$/.test(name)) { errors.push(`${path}.headers：头名不合法（${name}）`); continue; }
      // 凭据头只能由 auth.fields 拼出来（见 buildProbeRequest）。允许在这里写死一个
      // 「authorization: Bearer xxx」，等于把一枚令牌明文写进清单 —— 它会随目录发到所有人手里，
      // 而且验签只能证明「这份清单没被改」，证明不了「这枚令牌是发布者自己的」。
      if (/^(authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token)$/i.test(name)) {
        errors.push(`${path}.headers：${name} 属于凭据，不能写死在这里（凭据走 auth.fields，由用户填）`);
        continue;
      }
      if (!isText(value)) { errors.push(`${path}.headers.${name}：必须是字符串`); continue; }
      headers[name] = value;
    }
  }
  return {
    url: input.url,
    method,
    expect: [...expect],
    headers,
    // 探针请求成功后，从响应 JSON 里取哪个字段当「已连接：某某」。
    // 取不到不算失败 —— 连上了就是连上了，只是不知道叫啥。
    labelPath: isText(input.labelPath) ? input.labelPath : ''
  };
}

/**
 * 校验一份连接器清单。与模板共用同一套顶层规矩（schema / 签名 / 未知字段），
 * 差别在：**没有 bot、没有 skills、没有权限** —— 连接器不是机器人。
 */
export function validateConnector(input, path = 'connector') {
  const errors = [];
  if (!isObj(input)) return { ok: false, errors: [`${path}：必须是对象`], value: null };

  const allowed = new Set([
    'schema', 'kind', 'id', 'version', 'name', 'summary', 'description', 'author', 'license',
    'tags', 'category', 'service', 'availability', 'auth', 'probe', 'actions', 'manualSteps',
    'limitations', 'homepage', 'signature', 'tokenProbe'
  ]);
  for (const key of Object.keys(input)) {
    if (allowed.has(key)) continue;
    if (key.startsWith('x-')) continue;
    errors.push(`${path}.${key}：未知字段`);
  }

  if (input.schema !== CONNECTOR_SCHEMA) errors.push(`${path}.schema：连接器要用 ${CONNECTOR_SCHEMA}`);
  if (input.kind !== 'connector') errors.push(`${path}.kind：必须是 connector`);
  if (!isText(input.id) || !/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(input.id)) {
    errors.push(`${path}.id：必须是 publisher/slug 的形式`);
  }
  if (!isText(input.version) || !/^\d+\.\d+\.\d+$/.test(input.version)) errors.push(`${path}.version：必须是 semver`);
  if (!isText(input.name)) errors.push(`${path}.name：必须有名字`);
  if (!isText(input.summary)) errors.push(`${path}.summary：必须有一句话说明它连的是什么`);
  if (!CATEGORIES[input.category]) {
    errors.push(`${path}.category：只能是 ${Object.keys(CATEGORIES).join(' / ')}`);
  }
  if (!AVAILABILITY[input.availability]) {
    errors.push(`${path}.availability：只能是 ${Object.keys(AVAILABILITY).join(' / ')}`);
  }
  if (!isText(input.service)) errors.push(`${path}.service：必须写清连的是谁（域名或平台名）`);

  const auth = isObj(input.auth) ? input.auth : null;
  if (!auth) {
    errors.push(`${path}.auth：必须有凭据声明（没有凭据的连接器请写 {type:"none", fields:[…]}）`);
  } else {
    for (const key of Object.keys(auth)) {
      if (!['type', 'fields', 'header', 'scheme', 'note'].includes(key)) errors.push(`${path}.auth.${key}：未知字段`);
    }
    if (!AUTH_TYPES.has(auth.type)) errors.push(`${path}.auth.type：只能是 ${[...AUTH_TYPES].join(' / ')}`);
    if (auth.header !== undefined && !/^[A-Za-z0-9-]{1,40}$/.test(String(auth.header))) errors.push(`${path}.auth.header：头名不合法`);
    if (auth.scheme !== undefined && typeof auth.scheme !== 'string') errors.push(`${path}.auth.scheme：必须是字符串`);
  }
  const fields = auth ? checkFields(auth.fields, `${path}.auth.fields`, errors) : [];
  const probe = checkProbe(input.probe, `${path}.probe`, errors);
  let tokenProbe = null;
  if (input.tokenProbe !== undefined) {
    if (!tokenProbeProfile(input)) errors.push(`${path}.tokenProbe：只允许对应官方 OAuth 应用的受控只读探针，不能同时声明 probe`);
    else tokenProbe = { provider: input.tokenProbe.provider };
  }
  if (auth?.type === 'oauth2' && probe) errors.push(`${path}.probe：OAuth 应用必须使用 tokenProbe，不能直接带空凭据发请求`);

  const actions = [];
  if (input.actions !== undefined) {
    if (!Array.isArray(input.actions)) errors.push(`${path}.actions：必须是数组`);
    else {
      const seen = new Set();
      for (const [index, action] of input.actions.entries()) {
        const at = `${path}.actions[${index}]`;
        if (!isObj(action)) { errors.push(`${at}：必须是对象`); continue; }
        for (const key of Object.keys(action)) {
          if (!['id', 'name', 'summary', 'verb'].includes(key)) errors.push(`${at}.${key}：未知字段`);
        }
        if (!isText(action.id) || !ACTION_ID.test(action.id)) { errors.push(`${at}.id：只能是小写短横线 id`); continue; }
        if (seen.has(action.id)) { errors.push(`${at}.id：${action.id} 重复了`); continue; }
        seen.add(action.id);
        if (!isText(action.name)) { errors.push(`${at}.name：必须有名字`); continue; }
        if (!VERBS.has(action.verb)) { errors.push(`${at}.verb：只能是 read 或 write`); continue; }
        actions.push({ id: action.id, name: action.name.trim(), summary: isText(action.summary) ? action.summary.trim() : '', verb: action.verb });
      }
    }
  }

  const manualSteps = Array.isArray(input.manualSteps)
    ? input.manualSteps.filter(isText).map((step) => step.trim())
    : [];
  const limitations = Array.isArray(input.limitations)
    ? input.limitations.filter(isText).map((item) => item.trim())
    : [];

  // 没有公开接口的条目：不许声明探针、也不许声明能做的事 —— 否则页面上会出现一个
  // 点了必然失败的「连接」按钮，而失败原因跟用户填的东西毫无关系。
  if (input.availability === 'no-public-api') {
    if (probe) errors.push(`${path}：没有公开接口就不能声明 probe（那个探针永远连不上）`);
    if (actions.length) errors.push(`${path}：没有公开接口就不能声明 actions（填了就是假的）`);
    if (manualSteps.length === 0) errors.push(`${path}.manualSteps：没有接口就得写出能手动走的路（否则这条条目没有用处）`);
  }
  if (input.availability === 'api' && !probe) {
    errors.push(`${path}.probe：说「有公开接口」就得给出验证办法，否则用户填完不知道对没对`);
  }
  if (input.availability === 'api' && fields.length === 0) {
    errors.push(`${path}.auth.fields：有公开接口却没有凭据字段（真无凭据的接口把它标成 none 并写清为什么）`);
  }
  // 标准协议这一档：凭据要有、能做的事要有，探针不能有。
  // 探针在本项目里的含义是「发一个 HTTP 请求看通不通」，对 IMAP 这条路根本不成立，
  // 留着它只会让「测试连接」每次都失败，而失败与用户填的授权码无关。
  if (input.availability === 'protocol') {
    if (probe) errors.push(`${path}：标准协议（IMAP/SMTP 等）不是 HTTP 接口，不能声明 probe`);
    if (fields.length === 0) errors.push(`${path}.auth.fields：标准协议同样要凭据（不然连不上任何邮箱）`);
    if (actions.length === 0) errors.push(`${path}.actions：说能连就得写清能做什么（读邮件？发邮件？）`);
  }
  if (input.availability === 'oauth-app' && manualSteps.length === 0 && !auth?.note) {
    errors.push(`${path}：要登记应用就得说清在哪儿登记（auth.note 或 manualSteps）`);
  }

  for (const key of ['tags']) {
    if (input[key] !== undefined && (!Array.isArray(input[key]) || input[key].some((item) => typeof item !== 'string'))) {
      errors.push(`${path}.${key}：必须是字符串数组`);
    }
  }
  if (input.author !== undefined && !isObj(input.author)) errors.push(`${path}.author：必须是对象`);

  // 签名要原样带出来：`verify` 与界面都靠「这一版有没有签名」说话。
  // 漏掉它的后果不是报错，而是每一份已签名的连接器都被显示成「未签名」——
  // 一个看起来像「作者偷懒」的假结论（模板那边就是这么读的，见 market.mjs 的 `value.signature`）。
  let signature = null;
  if (input.signature !== undefined) {
    const sig = input.signature;
    if (isObj(sig) && sig.alg === 'ed25519' && isText(sig.keyId) && isText(sig.value)) {
      signature = { alg: 'ed25519', keyId: sig.keyId, value: sig.value };
    } else {
      errors.push(`${path}.signature：格式不对（要有 alg / keyId / value）`);
    }
  }

  if (errors.length) return { ok: false, errors, value: null };
  return {
    ok: true,
    errors: [],
    value: {
      schema: CONNECTOR_SCHEMA,
      kind: 'connector',
      id: input.id.trim(),
      version: input.version,
      name: input.name.trim(),
      summary: input.summary.trim(),
      description: isText(input.description) ? input.description.trim() : '',
      author: input.author ? { name: input.author.name || '' } : { name: '' },
      license: isText(input.license) ? input.license : '',
      tags: Array.isArray(input.tags) ? [...input.tags] : [],
      category: input.category,
      service: input.service.trim(),
      availability: input.availability,
      auth: {
        type: auth.type,
        fields,
        header: isText(auth.header) ? auth.header : '',
        scheme: typeof auth.scheme === 'string' ? auth.scheme : '',
        note: isText(auth.note) ? auth.note.trim() : ''
      },
      probe,
      ...(tokenProbe ? { tokenProbe } : {}),
      actions,
      manualSteps,
      limitations,
      // 只带出来展示（「这版是谁签的」），验签一律用原始解析结果 —— 与目录那边同一条规矩。
      ...(signature ? { signature } : {})
    }
  };
}

/** 「这类条目现在能不能连」的一句话。界面用它，CLI 也用它 —— 措辞只有一份。 */
export function describeAvailability(availability) {
  return AVAILABILITY[availability] || availability;
}

/**
 * 把「凭据 + 声明」拼成一次真实请求。
 * 纯函数，不发请求 —— 发请求在 server/connections.mjs（那里才有超时与网络）。
 * 凭据值只在这里被拼进头/查询串，任何日志与返回值都不该带它。
 */
export function buildProbeRequest(connector, credentials = {}) {
  const probe = connector && connector.probe;
  if (!probe || connector.auth?.type === 'oauth2') return null;
  const headers = { ...probe.headers, accept: 'application/json' };
  const auth = connector.auth || { type: 'none', fields: [] };
  if (auth.type === 'bearer') {
    const first = auth.fields[0];
    headers[auth.header || 'authorization'] = `${auth.scheme || 'Bearer '}${credentials[first.key] || ''}`;
  } else if (auth.type === 'basic') {
    const [user, pass] = auth.fields;
    const encoded = Buffer.from(`${credentials[user.key] || ''}:${credentials[pass.key] || ''}`, 'utf8').toString('base64');
    headers[auth.header || 'authorization'] = `Basic ${encoded}`;
  } else if (auth.type === 'header') {
    const first = auth.fields[0];
    headers[auth.header || 'x-api-key'] = `${auth.scheme || ''}${credentials[first.key] || ''}`;
  }
  return { url: probe.url, method: probe.method, headers, expect: probe.expect, labelPath: probe.labelPath, missing: missingFields(connector, credentials) };
}

/** 还差哪些字段没填。缺字段不发请求 —— 发出去也只会拿一个 401，还白白把半个凭据送出去。 */
export function missingFields(connector, credentials = {}) {
  const auth = connector && connector.auth;
  if (!auth || !Array.isArray(auth.fields)) return [];
  return auth.fields.filter((field) => typeof credentials[field.key] !== 'string' || credentials[field.key].trim() === '').map((field) => field.key);
}

// tokenProbe 只选择内置的供应商协议；清单不能指定接收密钥或 token 的任意 URL。
export const OAUTH_PROFILES = Object.freeze({
  'feishu-tenant': Object.freeze({
    id: 'openbot/feishu', service: 'open.feishu.cn',
    tokenUrl: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    probeUrl: 'https://open.feishu.cn/open-apis/bot/v3/info',
    tokenField: 'tenant_access_token', expiresField: 'expire', transport: 'bearer'
  }),
  'wechat-mp': Object.freeze({
    id: 'openbot/wechat-mp', service: 'api.weixin.qq.com',
    tokenUrl: 'https://api.weixin.qq.com/cgi-bin/token',
    probeUrl: 'https://api.weixin.qq.com/cgi-bin/getcallbackip',
    tokenField: 'access_token', expiresField: 'expires_in', transport: 'query'
  })
});

export function tokenProbeProfile(connector) {
  const declaration = connector?.tokenProbe;
  if (!isObj(declaration) || Object.keys(declaration).some((key) => key !== 'provider')) return null;
  if (typeof declaration.provider !== 'string' || !Object.hasOwn(OAUTH_PROFILES, declaration.provider)) return null;
  const profile = OAUTH_PROFILES[declaration.provider];
  if (!profile || connector.id !== profile.id || connector.service !== profile.service
    || connector.availability !== 'oauth-app' || connector.auth?.type !== 'oauth2' || connector.probe) return null;
  const keys = connector.auth.fields?.map((field) => field.key).sort();
  return Array.isArray(keys) && keys.join(',') === 'appId,appSecret' ? profile : null;
}
