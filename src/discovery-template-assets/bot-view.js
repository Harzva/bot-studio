    const sharedRoles = (report.sharedRoles || []).filter(group => group?.profileId && group.profile?.title);
    byId("bot-init").hidden = false;
    byId("init-nav").hidden = false;
    const projectsByRank = new Map(rows.map(project => [project.rank, project]));
    const existingRoles = new Map();
    function addRelationship(name, state, project, reason = "") {
      const key = name.split("（")[0];
      if (!existingRoles.has(key)) existingRoles.set(key, { name: key, bound: new Map(), reuse: new Map() });
      existingRoles.get(key)[state].set(project.rank, { project, reason });
    }
    for (const project of rows) {
      for (const name of project.boundBots || []) {
        addRelationship(name, "bound", project, name.split("（")[1]?.replace(/）$/, ""));
      }
      for (const bot of project.bots || []) {
        if (bot.kind === "协作建议") addRelationship(bot.name, "reuse", project, bot.reason);
      }
    }
    const botVaultKnown = Array.isArray(inventory?.botVaults);
    const knownLiveEmpty = device?.status === "live" && botVaultKnown && !sharedRoles.length && !existingRoles.size;
    function botProjectList(entries) {
      const list = node("ul");
      for (const { project, reason } of entries) {
        const li = node("li", null, "bot-project-link");
        const link = node("a", "Top " + n(project.rank) + " · " + project.name);
        link.href = "#project-" + project.rank;
        li.append(link, document.createTextNode(" · " + n(project.main) + " 主会话" + (reason ? " · " + reason : "")));
        list.append(li);
      }
      return list;
    }
    if (sharedRoles.length || existingRoles.size) {
      const boundCount = [...existingRoles.values()].filter(role => role.bound.size).length;
      byId("bot-init-context").textContent = "原资料库 · " + countLabel(report.rosterSnapshotCount, " 个 BOT") + " · " +
        n(boundCount) + " 个有已核对绑定 · " + n(existingRoles.size - boundCount) + " 个建议协作 · " + n(sharedRoles.length) + " 个共享角色";
      const selection = new Map();
      const items = [];
      byId("init-recommended").hidden = !sharedRoles.length;
      byId("init-export").hidden = !sharedRoles.length;
      const selected = () => sharedRoles.filter(group => selection.get(group.profileId)?.checked);
      function selectedProfiles() {
        const profiles = new Map(selected().map(group => [group.profileId, { ...group.profile, projects: [] }]));
        for (const project of rows) {
          const choice = project.sharedRecommendations?.find(role => profiles.has(role.profileId));
          if (!choice) continue;
          profiles.get(choice.profileId).projects.push({ rank: project.rank, name: project.name,
            workDirectory: project.folder, workTags: project.workTags, evidence: choice.evidence });
        }
        return [...profiles.values()].filter(profile => profile.projects.length);
      }
      function applySelection() {
        const profiles = selectedProfiles();
        const covered = profiles.reduce((sum, profile) => sum + profile.projects.length, 0);
        const count = selected().length;
        byId("init-selected").hidden = !sharedRoles.length;
        byId("init-selected").textContent = "已选 " + n(count) + " 个角色 · 草案分配 " + n(profiles.length) +
          " 个角色、" + n(covered) + " 个工程";
        byId("init-export").disabled = !profiles.length;
      }
      for (const group of sharedRoles) {
        const item = node("li");
        item.id = "bot-" + group.profileId;
        const checkbox = node("input");
        checkbox.type = "checkbox";
        checkbox.setAttribute("aria-label", "选择 " + group.profile.title);
        checkbox.addEventListener("change", applySelection);
        const projects = (group.projectRanks || []).flatMap(rank => {
          const project = projectsByRank.get(rank);
          if (!project) return [];
          const recommendation = project.sharedRecommendations?.find(role => role.profileId === group.profileId);
          return [{ project, reason: recommendation?.evidence?.join("、") || "" }];
        });
        const card = profileCard({ initialProfile: {
          ...group.profile, description: group.profile.description + " · " + n(projects.length) + " 个工程"
        }, projects }, true);
        selection.set(group.profileId, checkbox);
        items.push({ item, kind: ["shared"] });
        item.append(checkbox, card);
        byId("init-list").append(item);
      }
      for (const role of [...existingRoles.values()].sort((a, b) => b.bound.size - a.bound.size || b.reuse.size - a.reuse.size || a.name.localeCompare(b.name))) {
        const item = node("li", null, "bot-relationship");
        const detail = node("details", null, "profile-card");
        const summary = node("summary");
        summary.append(botMark(role.name), document.createTextNode(" · " +
          [role.bound.size ? n(role.bound.size) + " 个原资料库绑定" : "", role.reuse.size ? n(role.reuse.size) + " 个协作建议" : ""].filter(Boolean).join(" · ")));
        const fields = node("div", null, "profile-fields");
        if (role.bound.size) fields.append(node("h4", "已核对绑定"), botProjectList(role.bound.values()));
        if (role.reuse.size) fields.append(node("h4", "建议协作"), botProjectList(role.reuse.values()));
        detail.append(summary, fields);
        item.append(detail);
        items.push({ item, kind: [...(role.bound.size ? ["bound"] : []), ...(role.reuse.size ? ["reuse"] : [])] });
        byId("init-list").append(item);
      }
      byId("bot-view-filter").addEventListener("change", event => {
        for (const { item, kind } of items) item.hidden = Boolean(event.target.value) && !kind.includes(event.target.value);
      });
      byId("init-recommended").addEventListener("click", () => {
        for (const checkbox of selection.values()) checkbox.checked = true;
        applySelection();
      });
      byId("init-export").addEventListener("click", () => {
        downloadJSON({ status: "共享角色配置草案", profiles: selectedProfiles() }, "BOT 共享角色配置草案.json");
      });
      applySelection();
    } else {
      const empty = byId("bot-empty");
      empty.textContent = knownLiveEmpty
        ? "本轮扫描范围内未发现 BOT 绑定或共享 Profile。"
        : "工程的 BOT 绑定与共享角色证据待采集。";
      empty.hidden = false;
      byId("bot-init-panel").hidden = true;
    }
