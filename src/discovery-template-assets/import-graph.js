function mountImportGraph(host, { rows, agentLogos, botLogos, sharedRoles = [] }) {
  if (!host || !rows.length) return;
  const pageSize = 6;
  const profiles = new Map(sharedRoles.map(group => [group.profileId, group.profile]));
  const groups = [
    ["agent", "智能体"], ["project", "工程"], ["folder", "工作目录"], ["session", "会话"], ["bot", "BOT"]
  ];
  const number = value => Number.isFinite(value) ? new Intl.NumberFormat("zh-CN").format(value) : "—";
  const make = (tag, name, label) => {
    const element = document.createElement(tag);
    if (name) element.className = name;
    if (label != null) element.textContent = label;
    return element;
  };
  const diagram = (tag, attributes) => {
    const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
    return element;
  };
  const numericFile = record => {
    const value = record?.fileCount;
    if (!Number.isFinite(value)) return "文件数未核实";
    return (record.fileStatus === "partial" ? "至少 " : "") + number(value) + " 个文件";
  };
  const metric = (label, value) => {
    const row = make("div", "import-graph-fact");
    row.append(make("dt", "", label), make("dd", "", value));
    return row;
  };
  const newButton = (name, label) => {
    const control = make("button", name, label);
    control.type = "button";
    return control;
  };
  const wrappedControl = (label, input) => {
    const wrapper = make("label", "import-graph-field");
    wrapper.append(make("span", "", label), input);
    return wrapper;
  };

  const toolbar = make("div", "import-graph-controls");
  const scope = make("select");
  scope.id = "graph-scope";
  for (const [key, label] of [["priority", "首批 6 个"], ["actionable", "优先和按需"], ["all", "全部工程"]]) {
    const option = make("option", "", label);
    option.value = key;
    scope.append(option);
  }
  const search = make("input");
  search.id = "graph-search";
  search.type = "search";
  search.placeholder = "名称、Top 排名、路径或标签";
  const previous = newButton("button", "上一页");
  const next = newButton("button", "下一页");
  const clear = newButton("button", "取消聚焦");
  previous.id = "graph-prev";
  next.id = "graph-next";
  clear.id = "graph-clear";
  toolbar.append(wrappedControl("工程范围", scope), wrappedControl("找工程", search), previous, next, clear);

  const context = make("div", "import-graph-context");
  const status = make("p", "import-graph-status");
  status.id = "graph-status";
  status.setAttribute("role", "status");
  const legend = make("div", "import-graph-legend");
  for (const [key, label] of [["native", "已核实关系"], ["bound", "已有 BOT 归属"], ["proposal", "新建或协作建议"]]) {
    const item = make("span");
    item.append(make("i", key), document.createTextNode(label));
    legend.append(item);
  }
  context.append(status, legend);
  const viewport = make("div", "import-graph-viewport");
  viewport.id = "graph-viewport";
  viewport.tabIndex = 0;
  viewport.setAttribute("role", "region");
  viewport.setAttribute("aria-label", "五栏关系图，可横向滚动");
  const board = make("div", "import-graph-board");
  const wires = diagram("svg", { class: "import-graph-wires", "aria-hidden": "true" });
  const columns = make("div", "import-graph-columns");
  board.append(wires, columns);
  viewport.append(board);
  const inspector = make("aside", "import-graph-inspector");
  inspector.id = "graph-inspector";
  inspector.setAttribute("aria-label", "所选节点详情");
  host.replaceChildren(toolbar, context, viewport, inspector);

  let page = 0;
  let selected = null;
  let nodes = new Map();
  let links = [];
  let visible = [];
  let frame = 0;

  function addNode(id, kind, label, subtitle, project, logo) {
    if (!nodes.has(id)) {
      nodes.set(id, { id, kind, label, subtitle, logo, projects: new Map() });
    }
    const entry = nodes.get(id);
    entry.projects.set(project.rank, project);
    return entry;
  }

  function addLink(from, to, kind, project, label) {
    links.push({ from, to, kind, rank: project.rank, label });
  }

  function projectGraph(project) {
    const { rank, name, folder, main, sessionTotal, conventions } = project;
    const projectID = "project-" + rank;
    const folderID = "folder-" + rank;
    const sessionID = "session-" + rank;
    const lastFolder = folder?.split("/").filter(Boolean).at(-1) || folder || "目录未核实";
    const grade = Number.isFinite(conventions?.score) ? " · 规范性 " + conventions.score + "/100" : "";
    addNode(projectID, "project", name, "Top " + rank + " · " + project.tier + grade, project);
    addNode(folderID, "folder", lastFolder, numericFile(conventions), project);
    addNode(sessionID, "session", number(main) + " 主会话", number(sessionTotal) + " 条全部记录", project);
    addLink(projectID, folderID, "native", project, "工程工作目录");
    if (sessionTotal > 0) addLink(folderID, sessionID, "native", project, "目录中的原生会话");

    for (const source of project.sourceCounts || []) {
      if (!(source.total > 0)) continue;
      const id = "agent-" + source.name;
      const entry = addNode(id, "agent", source.name, "", project, agentLogos?.[source.name]);
      entry.total = (entry.total || 0) + source.total;
      addLink(id, projectID, "native", project, source.name + " · " + number(source.total) + " 条记录");
    }
    for (const bound of project.boundBots || []) {
      const name = bound.split("（")[0];
      const id = "bot-" + name;
      const entry = addNode(id, "bot", name, "已有归属", project, botLogos?.[name]);
      entry.subtitle = "已有归属";
      addLink(projectID, id, "bound", project, bound);
    }
    for (const recommendation of project.sharedRecommendations || []) {
      const profile = profiles.get(recommendation.profileId);
      if (!profile) continue;
      const id = "proposal-" + profile.id;
      addNode(id, "bot", profile.title, "共享角色", project, botLogos?.["proposal:" + profile.avatarKey] || botLogos?.[""]);
      addLink(projectID, id, "proposal", project, recommendation.evidence.join("、"));
    }
    for (const suggestion of project.bots || []) {
      if (suggestion.kind !== "协作建议" || !botLogos?.[suggestion.name]) continue;
      const id = "bot-" + suggestion.name;
      addNode(id, "bot", suggestion.name, "建议协作", project, botLogos[suggestion.name]);
      addLink(projectID, id, "proposal", project, suggestion.reason || "协作建议");
    }
  }

  function showProject(entry, project) {
    const line = make("div", "import-graph-detail-name");
    const link = make("a", "", "查看工程与逐会话明细");
    link.href = "#project-" + project.rank;
    line.append(make("h4", "", "Top " + project.rank + " · " + project.name), link);
    inspector.append(line);
    const codes = make("p", "import-graph-details-meta", [
      project.tier, project.gitStatus, ...(project.workTags || [])
    ].filter(Boolean).join(" · "));
    const path = make("p", "import-graph-path", project.folder);
    if (entry.kind === "folder") inspector.append(path, codes);
    else inspector.append(codes, path);
    const usage = project.usage || {};
    const facts = make("dl", "import-graph-facts");
    facts.append(
      metric("规范性", Number.isFinite(project.conventions?.score) ? project.conventions.score + " / 100" : "未评分"),
      metric("文件", numericFile(project.conventions)),
      metric("主会话 / 全部记录", number(project.main) + " / " + number(project.sessionTotal)),
      metric("已查 Token", number(usage.tokens)),
      metric("已查主会话用户输入", number(usage.mainUserInputs))
    );
    inspector.append(facts);
    if (usage.codexAccounts?.length) {
      inspector.append(make("p", "import-graph-details-meta", "Codex 账号 · " +
        usage.codexAccounts.map(account => account.label + " " + number(account.count) + " 条").join("、")));
    }
  }

  function showDetails(entry) {
    inspector.replaceChildren();
    if (!entry) {
      inspector.append(make("p", "import-graph-details-meta", "点选节点查看相邻关系、账号或工程投入。"));
      return;
    }
    const projectList = [...entry.projects.values()];
    if (entry.kind === "project" || entry.kind === "folder" || entry.kind === "session") {
      showProject(entry, projectList[0]);
      return;
    }
    inspector.append(make("h4", "", entry.label + " · " + projectList.length + " 个关联工程"));
    if (entry.kind === "agent") {
      inspector.append(make("p", "import-graph-details-meta", number(entry.total) + " 条会话记录，限于当前图上工程。"));
    }
    const list = make("ul", "import-graph-related");
    for (const project of projectList) {
      const item = make("li");
      const link = make("a", "", "Top " + project.rank + " · " + project.name);
      link.href = "#project-" + project.rank;
      item.append(link);
      if (entry.kind === "agent") {
        const source = project.sourceCounts.find(record => record.name === entry.label);
        item.append(make("span", "", number(source.main) + " 主会话 / " + number(source.total) + " 条"));
        if (entry.label === "Codex" && project.usage?.codexAccounts?.length) {
          const accounts = project.usage.codexAccounts.map(account => account.label + " " + number(account.count) + " 条");
          item.append(make("p", "import-graph-details-meta", accounts.join("、")));
        }
      } else {
        const relations = links.filter(wire => wire.rank === project.rank && wire.to === entry.id);
        item.append(make("span", "", relations.map(relation => relation.label).join(" · ")));
      }
      list.append(item);
    }
    inspector.append(list);
  }

  function applySelection() {
    const entry = nodes.get(selected);
    let connectedLinks = links;
    if (entry) {
      connectedLinks = links.filter(link => {
        if (!entry.projects.has(link.rank)) return false;
        if (entry.kind === "project" || entry.kind === "folder" || entry.kind === "session") return true;
        const isProjectPath = nodes.get(link.from).kind === "project" && link.to.startsWith("folder-") ||
          link.from.startsWith("folder-") && link.to.startsWith("session-");
        return link.from === selected || link.to === selected || isProjectPath;
      });
    }
    const nearby = new Set([selected, ...connectedLinks.flatMap(link => [link.from, link.to])]);
    const active = new Set(connectedLinks);
    for (const node of nodes.values()) {
      node.button.classList.toggle("is-dimmed", Boolean(entry) && !nearby.has(node.id));
      node.button.classList.toggle("is-selected", selected === node.id);
      node.button.setAttribute("aria-pressed", String(selected === node.id));
    }
    for (const link of links) {
      link.active = Boolean(entry) && active.has(link);
      link.dimmed = Boolean(entry) && !active.has(link);
      if (link.path) {
        link.path.classList.toggle("is-selected", link.active);
        link.path.classList.toggle("is-dimmed", link.dimmed);
      }
    }
    clear.disabled = !entry;
    showDetails(entry);
  }

  function drawWires() {
    frame = 0;
    const bounds = board.getBoundingClientRect();
    const layout = new Map([...nodes].map(([key, entry]) => [key, entry.button.getBoundingClientRect()]));
    wires.setAttribute("viewBox", "0 0 " + board.clientWidth + " " + board.clientHeight);
    const paths = document.createDocumentFragment();
    for (const link of links) {
      const start = layout.get(link.from);
      const end = layout.get(link.to);
      const x1 = start.right - bounds.left;
      const x2 = end.left - bounds.left;
      const y1 = start.top + start.height / 2 - bounds.top;
      const y2 = end.top + end.height / 2 - bounds.top;
      const mid = (x1 + x2) / 2;
      const path = diagram("path", {
        d: "M " + x1 + " " + y1 + " C " + mid + " " + y1 + " " + mid + " " + y2 + " " + x2 + " " + y2,
        class: link.kind + (link.active ? " is-selected" : "") + (link.dimmed ? " is-dimmed" : ""),
        "data-graph-from": link.from,
        "data-graph-to": link.to
      });
      paths.append(path);
      link.path = path;
    }
    wires.replaceChildren(paths);
  }

  function scheduleWires() {
    if (!frame) frame = requestAnimationFrame(drawWires);
  }

  function normalized(value) {
    return String(value).normalize("NFKC").toLowerCase().trim();
  }

  function render() {
    const term = normalized(search.value);
    const matchRank = /^(?:(?:top|第|#)\s*)?(\d{1,3})(?:\s*名)?$/.exec(term);
    const eligible = rows.filter(project => {
      if (term) {
        if (matchRank) return project.rank === Number(matchRank[1]);
        return normalized([project.name, project.folder, ...(project.workTags || [])].join(" ")).includes(term);
      }
      if (scope.value === "priority") return project.rank <= 6;
      return scope.value === "all" || ["优先导入", "按需导入"].includes(project.tier);
    });
    const pages = Math.max(1, Math.ceil(eligible.length / pageSize));
    page = Math.min(page, pages - 1);
    visible = eligible.slice(page * pageSize, (page + 1) * pageSize);
    nodes = new Map();
    links = [];
    for (const project of visible) projectGraph(project);
    if (!nodes.has(selected)) selected = null;
    previous.disabled = page === 0;
    next.disabled = page + 1 >= pages;
    status.textContent = eligible.length
      ? "第 " + (page + 1) + " / " + pages + " 页 · " + eligible.length + " 个工程"
      : "没有匹配的工程";
    viewport.hidden = !visible.length;
    columns.replaceChildren();
    for (const [kind, heading] of groups) {
      const column = make("section", "import-graph-lane import-graph-lane-" + kind);
      const candidates = [...nodes.values()].filter(record => record.kind === kind);
      if (kind === "agent") candidates.sort((left, right) => right.total - left.total);
      if (kind === "bot") candidates.sort((left, right) => {
        const first = record => [...record.projects.keys()][0];
        return first(left) - first(right);
      });
      const title = make("h3", "import-graph-lane-heading");
      title.append(make("span", "", heading), make("span", "", number(candidates.length)));
      column.append(title);
      for (const entry of candidates) {
        const button = newButton("import-graph-node");
        button.dataset.graphNode = entry.id;
        button.dataset.graphKind = kind;
        const subtitle = kind === "agent" ? number(entry.total) + " 条记录" : entry.subtitle;
        button.setAttribute("aria-label", entry.label + " · " + subtitle);
        if (entry.logo) {
          const image = make("img", "import-graph-logo");
          image.alt = "";
          image.width = 18;
          image.height = 18;
          image.src = entry.logo;
          if (entry.label === "Kimi Code") image.classList.add("is-kimi");
          button.append(image);
        }
        const text = make("span", "import-graph-node-copy");
        text.append(make("span", "import-graph-node-name", entry.label), make("span", "import-graph-node-note", subtitle));
        button.append(text);
        button.addEventListener("click", () => {
          selected = selected === entry.id ? null : entry.id;
          applySelection();
        });
        entry.button = button;
        column.append(button);
      }
      columns.append(column);
    }
    applySelection();
    if (visible.length) scheduleWires();
    else wires.replaceChildren();
  }
  const resetView = () => {
    page = 0;
    selected = null;
    render();
  };
  scope.addEventListener("change", () => {
    search.value = "";
    resetView();
  });
  search.addEventListener("input", resetView);
  previous.addEventListener("click", () => { page--; render(); });
  next.addEventListener("click", () => { page++; render(); });
  clear.addEventListener("click", () => {
    const last = nodes.get(selected);
    selected = null;
    applySelection();
    last?.button.focus();
  });
  if (typeof ResizeObserver === "function") new ResizeObserver(scheduleWires).observe(board);
  else window.addEventListener("resize", scheduleWires);
  render();
}
