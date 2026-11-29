function buildProjectKnowledgeGraph(rows, { agentLogos = {}, botLogos = {}, sharedRoles = [] } = {}) {
  const nodes = new Map();
  const edges = new Map();
  const profiles = new Map(sharedRoles.map(group => [group.profileId, group.profile]));
  const nameOf = value => typeof value === "string" ? value.trim() : "";
  const usableLogo = value => typeof value === "string" && value.startsWith("data:image/") ? value : undefined;

  function addNode(id, kind, label, rank, logo) {
    if (!nodes.has(id)) {
      nodes.set(id, { id, kind, label, logo: usableLogo(logo), ranks: new Set() });
    }
    const node = nodes.get(id);
    node.ranks.add(rank);
    return node;
  }

  for (const row of rows) {
    const rank = row.rank;
    const projectId = "project-" + rank;
    const project = addNode(projectId, "project", row.name, rank);
    project.rank = rank;
    project.weight = Number.isFinite(row.main) ? Math.max(0, row.main) : 0;

    function relate(kind, label, relation, { count, logo, id = kind + "-" + label } = {}) {
      if (!label) return;
      addNode(id, kind, label, rank, logo);
      const key = JSON.stringify([projectId, id, relation]);
      if (!edges.has(key)) {
        edges.set(key, { source: projectId, target: id, kind: relation,
          ...(Number.isFinite(count) ? { count } : {}) });
      }
    }

    for (const tag of row.workTags || []) {
      relate("tag", nameOf(tag), "classified");
    }
    for (const source of row.sourceCounts || []) {
      if (!(source.total > 0)) continue;
      const label = nameOf(source.name);
      relate("agent", label, "observed", { count: source.total, logo: agentLogos[label] });
    }
    for (const account of row.usage?.codexAccounts || []) {
      if (!(account.count > 0)) continue;
      relate("account", nameOf(account.label), "account", { count: account.count, logo: agentLogos.Codex });
    }
    for (const bound of row.boundBots || []) {
      const label = nameOf(bound).split("（")[0].trim();
      relate("bot", label, "binding", { logo: botLogos[label] });
    }
    for (const bot of row.bots || []) {
      const label = nameOf(bot.name);
      const logo = usableLogo(botLogos[label]);
      if (bot.kind === "协作建议" && logo) relate("bot", label, "collaboration", { logo });
    }
    for (const recommendation of row.sharedRecommendations || []) {
      const profile = profiles.get(recommendation.profileId);
      if (profile) relate("proposal", nameOf(profile.title), "proposal", {
        id: "proposal-" + profile.id, logo: botLogos["proposal:" + profile.avatarKey] || botLogos[""],
      });
    }
  }

  return {
    nodes: [...nodes.values()].map(({ ranks, ...node }) => ({
      ...node,
      projectRanks: [...ranks].sort((a, b) => a - b),
      weight: node.kind === "project" ? node.weight : ranks.size,
    })),
    edges: [...edges.values()],
  };
}
