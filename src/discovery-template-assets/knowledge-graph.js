function mountProjectKnowledgeGraph(host, { rows, agentLogos, botLogos, sharedRoles }) {
  if (!host || !rows.length) return;
  const { nodes, edges } = buildProjectKnowledgeGraph(rows, { agentLogos, botLogos, sharedRoles });
  if (!nodes.length) return;

  const kinds = {
    project: "工程", tag: "工作标签", agent: "智能体", account: "Codex 账号",
    bot: "现有 BOT", proposal: "新建 BOT 草案"
  };
  const relations = {
    classified: "工作标签", observed: "会话来源", account: "Codex 账号",
    binding: "已有归属", proposal: "建议新建", collaboration: "建议协作"
  };
  const make = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const svg = (tag, attrs = {}) => {
    const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
    return element;
  };
  const button = (label, id) => {
    const element = make("button", label, "button knowledge-button");
    element.type = "button";
    if (id) element.id = id;
    return element;
  };
  const format = new Intl.NumberFormat("zh-CN");
  const count = value => Number.isFinite(value) ? format.format(value) : "—";
  const normalize = value => String(value).normalize("NFKC").trim().toLowerCase();
  const projectByRank = new Map(rows.map(row => [row.rank, row]));
  const byId = new Map(nodes.map(entry => [entry.id, entry]));
  const incident = new Map(nodes.map(entry => [entry.id, []]));
  const validEdges = edges.filter(edge => byId.has(edge.source) && byId.has(edge.target));
  for (const edge of validEdges) {
    incident.get(edge.source).push(edge);
    incident.get(edge.target).push(edge);
  }
  const neighbor = (edge, id) => byId.get(edge.source === id ? edge.target : edge.source);

  const toolbar = make("div", null, "knowledge-toolbar");
  const searchField = make("label", null, "knowledge-search");
  const search = make("input");
  search.id = "knowledge-search";
  search.type = "search";
  search.placeholder = "工程名、Top 排名、标签或账号";
  searchField.append(make("span", "查找节点"), search);
  const modes = make("div", null, "knowledge-actions");
  const local = button("仅看邻居", "knowledge-local");
  const reset = button("恢复全图", "knowledge-reset");
  const zoomIn = button("+", "knowledge-zoom-in");
  const zoomOut = button("−", "knowledge-zoom-out");
  const fitButton = button("适合窗口", "knowledge-fit");
  zoomIn.setAttribute("aria-label", "放大图谱");
  zoomOut.setAttribute("aria-label", "缩小图谱");
  modes.append(local, reset, fitButton, zoomOut, zoomIn);
  toolbar.append(searchField, modes);
  const matches = make("div", null, "knowledge-results");
  matches.id = "knowledge-search-results";
  matches.hidden = true;
  matches.setAttribute("role", "group");
  matches.setAttribute("aria-label", "图谱搜索结果");

  const legend = make("fieldset", null, "knowledge-legend");
  legend.append(make("legend", "图层"));
  const enabled = new Set(Object.keys(kinds));
  const layers = new Map();
  for (const [kind, title] of Object.entries(kinds)) {
    const label = make("label");
    const ink = make("span", null, "knowledge-key");
    ink.dataset.kind = kind;
    ink.setAttribute("aria-hidden", "true");
    if (kind === "project") {
      label.append(ink, make("span", title));
    } else {
      const input = make("input");
      input.type = "checkbox";
      input.checked = true;
      input.dataset.knowledgeLayer = kind;
      label.append(input, ink, make("span", title));
      layers.set(kind, input);
      input.addEventListener("change", () => {
        if (input.checked) enabled.add(kind);
        else enabled.delete(kind);
        if (selected && !enabled.has(selected.kind)) {
          selected = null;
          localOnly = false;
        }
        refresh();
        fitVisible();
      });
    }
    legend.append(label);
  }
  const status = make("p", null, "knowledge-status");
  status.id = "knowledge-status";
  status.setAttribute("role", "status");
  const graphArea = make("div", null, "knowledge-canvas");
  graphArea.id = "knowledge-canvas";
  const canvas = svg("svg", {
    id: "knowledge-svg", role: "group", tabindex: -1,
    "aria-label": "工程知识图谱。方向键切换节点，Shift 加方向键平移，回车选中，Esc 清除。"
  });
  const viewport = svg("g", { id: "knowledge-viewport" });
  const edgeLayer = svg("g", { "aria-hidden": "true" });
  const nodeLayer = svg("g");
  viewport.append(edgeLayer, nodeLayer);
  canvas.append(viewport);
  graphArea.append(canvas);
  const detail = make("aside", null, "knowledge-detail");
  detail.id = "knowledge-detail";
  detail.setAttribute("aria-label", "所选节点详情");
  const body = make("div", null, "knowledge-body");
  body.append(graphArea, detail);
  host.replaceChildren(toolbar, matches, legend, status, body);

  let selected = null;
  let localOnly = false;
  let visible = [];
  let searchMatches = [];
  let focused = nodes.find(entry => entry.rank === 1) || nodes[0];
  let world = { x: 0, y: 0, scale: 1 };
  let size = { width: 850, height: 560 };
  let drag;

  function initializeLayout() {
    const golden = Math.PI * (3 - Math.sqrt(5));
    nodes.forEach((entry, index) => {
      const distance = 31 * Math.sqrt(index + 1);
      const angle = index * golden;
      entry.x = Math.cos(angle) * distance * 1.3;
      entry.y = Math.sin(angle) * distance;
      entry.vx = 0;
      entry.vy = 0;
      const weight = Number.isFinite(entry.weight) ? Math.max(0, entry.weight) : 0;
      entry.radius = (entry.kind === "project" ? 4 : 6) + Math.min(8, Math.log10(weight + 1) * 3.35);
    });
    for (let iteration = 0; iteration < 122; iteration += 1) {
      const cooling = 1 - iteration / 150;
      for (let i = 0; i < nodes.length; i += 1) {
        const a = nodes[i];
        for (let j = i + 1; j < nodes.length; j += 1) {
          const b = nodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const d2 = Math.max(1, dx * dx + dy * dy);
          const d = Math.sqrt(d2);
          const bump = Math.max(0, a.radius + b.radius + 13 - d) * .18;
          const push = (Math.min(7, 635 / d2) + bump) / d;
          a.vx -= dx * push; a.vy -= dy * push;
          b.vx += dx * push; b.vy += dy * push;
        }
      }
      for (const edge of validEdges) {
        const a = byId.get(edge.source);
        const b = byId.get(edge.target);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const distance = Math.max(1, Math.hypot(dx, dy));
        const degree = Math.max(incident.get(a.id).length, incident.get(b.id).length);
        const ideal = 66 + Math.min(125, Math.sqrt(degree) * 12);
        const force = (distance - ideal) * .027 / distance;
        a.vx += dx * force; a.vy += dy * force;
        b.vx -= dx * force; b.vy -= dy * force;
      }
      for (const entry of nodes) {
        entry.vx = (entry.vx - entry.x * .007) * .68;
        entry.vy = (entry.vy - entry.y * .009) * .68;
        entry.x += entry.vx * cooling;
        entry.y += entry.vy * cooling;
      }
    }
  }

  initializeLayout();
  for (const entry of nodes) {
    entry.globalX = entry.x;
    entry.globalY = entry.y;
  }
  for (const edge of validEdges) {
    edge.line = svg("line", { class: "knowledge-edge", "data-relation": edge.kind });
    if (Number.isFinite(edge.count)) edge.line.style.strokeWidth = String(Math.min(2.5, .7 + Math.log10(edge.count + 1) * .45));
    edgeLayer.append(edge.line);
  }

  for (const entry of nodes) {
    const group = svg("g", {
      class: "knowledge-node", "data-kind": entry.kind, "data-knowledge-node": entry.id,
      role: "button", "aria-label": kinds[entry.kind] + " " + entry.label, tabindex: -1
    });
    group.append(svg("circle", { class: "knowledge-hit-area", r: Math.max(12, entry.radius + 4) }));
    group.append(svg("circle", { class: "knowledge-dot", r: entry.radius }));
    if (entry.logo) {
      const half = entry.radius * .66;
      const image = svg("image", {
        x: -half, y: -half, width: half * 2, height: half * 2, href: entry.logo,
        "aria-hidden": "true", class: entry.label === "Kimi Code" ? "knowledge-logo knowledge-kimi" : "knowledge-logo"
      });
      group.append(image);
    }
    const label = svg("text", { "text-anchor": "middle", y: entry.radius + 13, "aria-hidden": "true" });
    const characters = Array.from(entry.label);
    label.textContent = characters.length > 23 ? characters.slice(0, 22).join("") + "…" : entry.label;
    entry.labelWidth = Array.from(label.textContent)
      .reduce((width, character) => width + (character.codePointAt(0) > 127 ? 11 : 6.3), 6);
    group.append(label);
    const title = svg("title");
    title.textContent = entry.label;
    group.append(title);
    entry.group = group;
    group.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        choose(entry, true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        clearSelection();
      } else if (event.key.startsWith("Arrow") && !event.altKey && !event.ctrlKey && !event.metaKey) {
        if (event.shiftKey) {
          event.preventDefault();
          panByKey(event.key);
        } else if (moveFocus(entry, event.key)) {
          event.preventDefault();
        }
      }
    });
    nodeLayer.append(group);
  }

  function paintPositions() {
    for (const entry of nodes) entry.group.setAttribute("transform", "translate(" + entry.x + " " + entry.y + ")");
    for (const edge of validEdges) {
      const source = byId.get(edge.source);
      const target = byId.get(edge.target);
      edge.line.setAttribute("x1", source.x);
      edge.line.setAttribute("y1", source.y);
      edge.line.setAttribute("x2", target.x);
      edge.line.setAttribute("y2", target.y);
    }
  }
  paintPositions();

  function applyTransform() {
    viewport.setAttribute("transform", "translate(" + world.x + " " + world.y + ") scale(" + world.scale + ")");
  }

  function fitVisible() {
    if (!visible.length) return;
    const minX = Math.min(...visible.map(entry => entry.x - entry.radius));
    const maxX = Math.max(...visible.map(entry => entry.x + entry.radius));
    const minY = Math.min(...visible.map(entry => entry.y - entry.radius));
    const maxY = Math.max(...visible.map(entry => entry.y + entry.radius));
    const padding = 66;
    const scale = Math.min(1.6, (size.width - padding) / Math.max(92, maxX - minX),
      (size.height - padding) / Math.max(92, maxY - minY));
    world = { x: size.width / 2 - (minX + maxX) / 2 * scale,
      y: size.height / 2 - (minY + maxY) / 2 * scale, scale };
    applyTransform();
  }

  function zoom(amount, x = size.width / 2, y = size.height / 2) {
    const scale = Math.max(.18, Math.min(5, world.scale * amount));
    const ratio = scale / world.scale;
    world.x = x - (x - world.x) * ratio;
    world.y = y - (y - world.y) * ratio;
    world.scale = scale;
    applyTransform();
  }

  function factsFor(project) {
    const scope = project.conventions;
    const files = Number.isFinite(scope?.fileCount)
      ? (scope.fileStatus === "partial" ? "至少 " : "") + count(scope.fileCount) : "—";
    const facts = make("dl", null, "knowledge-facts");
    for (const [label, value] of [
      ["主会话", count(project.main)], ["全部记录", count(project.sessionTotal)],
      ["已查 Token", count(project.usage?.tokens)], ["主会话用户输入", count(project.usage?.mainUserInputs)],
      ["工作文件", files], ["规范性", Number.isFinite(scope?.score) ? count(scope.score) + " / 100" : "—"]
    ]) {
      const item = make("div");
      item.append(make("dt", label), make("dd", value));
      facts.append(item);
    }
    return facts;
  }

  function showDetail() {
    const title = make("h3", selected?.label || "全局图谱");
    detail.replaceChildren(make("p", selected ? kinds[selected.kind] : count(rows.length) + " 个工程", "knowledge-detail-kind"), title);
    if (!selected) {
      detail.append(make("p", "点选或搜索节点查看关系。拖动图面可平移，聚焦图谱后用滚轮缩放，也可用缩放按钮。"),
        make("p", "工程节点大小随主会话数变化，其他节点按关联工程数变化。虚线为新建或协作建议。"));
      return;
    }
    const project = projectByRank.get(selected.rank);
    if (project) {
      detail.append(make("p", ["Top " + project.rank, project.tier, project.gitStatus, ...(project.workTags || [])].filter(Boolean).join(" · ")),
        factsFor(project));
      const link = make("a", "查看工程与逐会话明细", "knowledge-detail-link");
      link.href = "#project-" + project.rank;
      detail.append(link);
    }
    const linked = incident.get(selected.id);
    detail.append(make("h4", "相邻节点 · " + count(linked.length)));
    if (!linked.length) {
      detail.append(make("p", "当前清单中没有可核关联。"));
      return;
    }
    const list = make("ul", null, "knowledge-neighbors");
    for (const edge of linked) {
      const entry = neighbor(edge, selected.id);
      const item = make("li");
      const action = button(entry.label);
      action.addEventListener("click", () => choose(entry, false, true));
      const suffix = Number.isFinite(edge.count) ? " · " + count(edge.count) + " 条" : "";
      item.append(action, make("small", (relations[edge.kind] || "已记录关系") + suffix));
      list.append(item);
    }
    detail.append(list);
  }

  function setFocus(entry, sendFocus) {
    if (focused) focused.group.setAttribute("tabindex", "-1");
    focused = entry;
    if (entry) {
      entry.group.setAttribute("tabindex", "0");
      if (sendFocus) {
        const x = entry.x * world.scale + world.x;
        const y = entry.y * world.scale + world.y;
        if (x < 25 || x > size.width - 25) world.x += size.width / 2 - x;
        if (y < 25 || y > size.height - 25) world.y += size.height / 2 - y;
        applyTransform();
        entry.group.focus({ preventScroll: true });
      }
    }
  }

  function arrangeVisible() {
    for (const entry of nodes) {
      entry.x = entry.globalX;
      entry.y = entry.globalY;
    }
    if (localOnly && selected) {
      selected.x = 0;
      selected.y = 0;
      const order = Object.keys(kinds);
      const neighbors = visible.filter(entry => entry !== selected).sort((a, b) =>
        order.indexOf(a.kind) - order.indexOf(b.kind) || b.weight - a.weight);
      let offset = 0;
      for (let ring = 0; offset < neighbors.length; ring += 1) {
        const group = neighbors.slice(offset, offset + 9 + 8 * ring);
        const radius = 128 + ring * 112;
        for (const [index, entry] of group.entries()) {
          const angle = 2 * Math.PI * (index + .35 * ring) / group.length - Math.PI / 2;
          entry.x = Math.cos(angle) * radius;
          entry.y = Math.sin(angle) * radius;
        }
        offset += group.length;
      }
    }
    paintPositions();
  }

  function readableLabels(candidates) {
    const accepted = new Set();
    const boxes = [];
    for (const entry of candidates) {
      const bounds = {
        left: entry.x - entry.labelWidth / 2,
        right: entry.x + entry.labelWidth / 2,
        top: entry.y + entry.radius + 1,
        bottom: entry.y + entry.radius + 16
      };
      if (boxes.some(other => bounds.left < other.right && bounds.right > other.left &&
          bounds.top < other.bottom && bounds.bottom > other.top)) continue;
      boxes.push(bounds);
      accepted.add(entry.id);
    }
    return accepted;
  }

  function refresh() {
    const near = new Set(selected ? [selected.id, ...incident.get(selected.id).map(edge => neighbor(edge, selected.id).id)] : []);
    const filtered = new Set();
    visible = nodes.filter(entry => enabled.has(entry.kind) && (!localOnly || near.has(entry.id)));
    arrangeVisible();
    for (const entry of visible) filtered.add(entry.id);
    const important = visible.filter(entry => entry.kind !== "project" && entry.kind !== "account" && entry.weight >= 7)
      .sort((a, b) => b.weight - a.weight).slice(0, 8);
    const neighborsWithLabels = selected ? visible.filter(entry => near.has(entry.id) && entry !== selected)
      .sort((a, b) => b.weight - a.weight).slice(0, localOnly ? 20 : 12) : [];
    const priorities = visible.filter(entry => entry.rank <= 6).sort((a, b) => a.rank - b.rank);
    const labels = readableLabels(selected ? [selected, ...neighborsWithLabels] : [...priorities, ...important]);
    for (const entry of nodes) {
      const group = entry.group;
      const inView = filtered.has(entry.id);
      group.style.display = inView ? "" : "none";
      group.classList.toggle("is-selected", selected === entry);
      group.classList.toggle("is-dimmed", Boolean(selected) && !near.has(entry.id));
      group.classList.toggle("shows-label", labels.has(entry.id));
      group.setAttribute("aria-pressed", String(selected === entry));
    }
    let edgeCount = 0;
    for (const edge of validEdges) {
      const allowed = filtered.has(edge.source) && filtered.has(edge.target);
      const active = selected && (edge.source === selected.id || edge.target === selected.id);
      edge.line.style.display = allowed ? "" : "none";
      edge.line.classList.toggle("is-dimmed", Boolean(selected) && !active);
      edge.line.classList.toggle("is-active", Boolean(active));
      if (allowed) edgeCount += 1;
    }
    if (!focused || !filtered.has(focused.id)) setFocus(visible[0]);
    local.disabled = !selected;
    local.textContent = localOnly ? "显示全部节点" : "仅看邻居";
    local.setAttribute("aria-pressed", String(localOnly));
    status.textContent = count(visible.filter(entry => entry.kind === "project").length) + " 个工程 · " +
      count(visible.length) + " 个节点 · " + count(edgeCount) + " 条关系";
    showDetail();
  }

  function clearSelection() {
    const wasLocal = localOnly;
    selected = null;
    localOnly = false;
    refresh();
    if (wasLocal) fitVisible();
  }

  function choose(entry, toggle, sendFocus = false) {
    if (toggle && entry === selected) {
      clearSelection();
      return;
    }
    selected = entry;
    enabled.add(entry.kind);
    if (layers.has(entry.kind)) layers.get(entry.kind).checked = true;
    setFocus(entry, false);
    refresh();
    if (localOnly) fitVisible();
    if (sendFocus) setFocus(entry, true);
  }

  const bearing = {
    ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]
  };
  function panByKey(direction) {
    const [x, y] = bearing[direction] || [0, 0];
    world.x -= 38 * x;
    world.y -= 38 * y;
    applyTransform();
  }

  function moveFocus(entry, direction) {
    const [x, y] = bearing[direction] || [0, 0];
    let closest;
    let best = Infinity;
    let bestAligned = false;
    for (const other of visible) {
      if (other === entry) continue;
      const dx = other.x - entry.x;
      const dy = other.y - entry.y;
      const radii = entry.radius + other.radius;
      const gap = dx * x + dy * y - radii;
      if (gap < -1) continue;
      const across = Math.abs(dx * y - dy * x);
      const aligned = across <= radii;
      const cost = gap + (aligned ? across * .01 : across * 2);
      if ((aligned && !bestAligned) || aligned === bestAligned && cost < best) {
        closest = other;
        best = cost;
        bestAligned = aligned;
      }
    }
    if (!closest) return false;
    setFocus(closest, true);
    return true;
  }

  function fromSearch(entry) {
    choose(entry, false, true);
    search.value = entry.label;
    matches.hidden = true;
    const scale = Math.max(1.2, world.scale);
    world = { x: size.width / 2 - entry.x * scale, y: size.height / 2 - entry.y * scale, scale };
    applyTransform();
  }

  search.addEventListener("input", () => {
    const query = normalize(search.value);
    const rankMatch = /^(?:(?:top|第|#)\s*)?(\d{1,3})(?:\s*名)?$/.exec(query);
    searchMatches = query ? nodes.filter(entry => {
      if (rankMatch) return entry.rank === Number(rankMatch[1]);
      const project = projectByRank.get(entry.rank);
      return normalize([entry.label, ...(project?.workTags || []), project?.folder || ""].join(" ")).includes(query);
    }).sort((a, b) => Number(normalize(b.label) === query) - Number(normalize(a.label) === query)
      || (a.rank || 999) - (b.rank || 999)).slice(0, 9) : [];
    matches.replaceChildren();
    matches.hidden = !query;
    if (query && !searchMatches.length) matches.append(make("span", "没有匹配的节点"));
    for (const entry of searchMatches) {
      const choice = button(entry.label + " · " + kinds[entry.kind]);
      choice.addEventListener("click", () => fromSearch(entry));
      matches.append(choice);
    }
  });
  search.addEventListener("keydown", event => {
    if (event.key === "Enter" && searchMatches.length && !matches.hidden) {
      event.preventDefault();
      fromSearch(searchMatches[0]);
    } else if (event.key === "Escape") {
      search.value = "";
      matches.hidden = true;
    }
  });

  local.addEventListener("click", () => {
    if (!selected) return;
    localOnly = !localOnly;
    refresh();
    fitVisible();
  });
  reset.addEventListener("click", () => {
    search.value = "";
    matches.hidden = true;
    for (const [kind, input] of layers) {
      enabled.add(kind);
      input.checked = true;
    }
    clearSelection();
    fitVisible();
  });
  fitButton.addEventListener("click", fitVisible);
  zoomIn.addEventListener("click", () => zoom(1.25));
  zoomOut.addEventListener("click", () => zoom(.8));

  function pointerPoint(event) {
    const bounds = canvas.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }
  canvas.addEventListener("wheel", event => {
    if (!canvas.contains(document.activeElement) && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const point = pointerPoint(event);
    zoom(event.deltaY < 0 ? 1.12 : 1 / 1.12, point.x, point.y);
  }, { passive: false });
  canvas.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag) return;
    const point = pointerPoint(event);
    const target = event.target.closest("[data-knowledge-node]");
    if (!target) canvas.focus({ preventScroll: true });
    drag = { ...point, id: event.pointerId, entry: target && byId.get(target.dataset.knowledgeNode), moved: false };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", event => {
    if (!drag || drag.id !== event.pointerId) return;
    const point = pointerPoint(event);
    const dx = point.x - drag.x;
    const dy = point.y - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    canvas.classList.add("is-dragging");
    if (drag.entry) {
      drag.entry.x += dx / world.scale;
      drag.entry.y += dy / world.scale;
      if (!localOnly) {
        drag.entry.globalX = drag.entry.x;
        drag.entry.globalY = drag.entry.y;
      }
      paintPositions();
    } else {
      world.x += dx;
      world.y += dy;
      applyTransform();
    }
    drag.x = point.x;
    drag.y = point.y;
  });
  const finish = event => {
    if (!drag || drag.id !== event.pointerId) return;
    if (event.type === "pointerup" && !drag.moved) {
      if (drag.entry) choose(drag.entry, true, true);
      else clearSelection();
    }
    drag = undefined;
    canvas.classList.remove("is-dragging");
  };
  canvas.addEventListener("pointerup", finish);
  canvas.addEventListener("pointercancel", finish);
  canvas.addEventListener("lostpointercapture", finish);
  canvas.addEventListener("keydown", event => {
    if (event.target !== canvas) return;
    if (event.shiftKey && bearing[event.key]) {
      event.preventDefault();
      panByKey(event.key);
    } else if (event.key === "Escape") {
      clearSelection();
    }
  });

  const resize = () => {
    if (!graphArea.clientWidth || !graphArea.clientHeight) return;
    size = { width: graphArea.clientWidth, height: graphArea.clientHeight };
    canvas.setAttribute("viewBox", "0 0 " + size.width + " " + size.height);
    fitVisible();
  };
  setFocus(focused);
  refresh();
  resize();
  new ResizeObserver(resize).observe(graphArea);
}
