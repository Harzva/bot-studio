"use strict";

const catalog = window.BotAsScenarios;
const modeList = document.getElementById("mode-list");
const targetList = document.getElementById("target-list");
let activeMode;
let activeTarget;

// The published guide also works when opening an exported copy from disk.
if (location.protocol === "file:") {
  for (const link of document.querySelectorAll("[data-site-path]")) {
    link.href = new URL(link.dataset.sitePath, "https://wave.sh.cn/openbot/").href;
  }
}

function routeLink(hash, text, current) {
  const link = document.createElement("a");
  link.href = "#" + hash;
  link.textContent = text;
  if (current) link.setAttribute("aria-current", "true");
  return link;
}

function render() {
  const [modeId, targetId] = location.hash.slice(1).split("/");
  if (modeId === "connections" && activeMode) return;
  const mode = catalog.find(item => item.id === modeId) || catalog[0];
  const target = mode.scenarios.find(item => item.id === targetId) || mode.scenarios[0];
  if (activeMode === mode && activeTarget === target) return;

  if (!activeMode) {
    for (const item of catalog) {
      const link = routeLink(item.id, item.label, false);
      const caption = document.createElement("span");
      caption.textContent = item.zh;
      link.append(caption);
      modeList.append(link);
    }
  }

  if (activeMode !== mode) {
    for (const link of modeList.children) {
      if (link.hash === "#" + mode.id) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    }
    targetList.replaceChildren(...mode.scenarios.map(item => routeLink(mode.id + "/" + item.id, item.name, false)));
  }
  for (const link of targetList.children) {
    if (link.hash === "#" + mode.id + "/" + target.id) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  }
  document.getElementById("scenario-title").textContent = target.name;
  document.getElementById("description").textContent = target.description;
  document.getElementById("status").textContent = target.status;
  document.getElementById("instruction").textContent = target.instruction;
  document.getElementById("interaction").textContent = mode.interaction;
  document.getElementById("scenario").hidden = false;
  if (activeMode) document.getElementById("announcement").textContent = mode.label + "，" + target.name + "，" + target.status;
  activeMode = mode;
  activeTarget = target;
}

if (Array.isArray(catalog) && catalog.length && catalog.every(mode => mode.scenarios?.length)) {
  render();
  window.addEventListener("hashchange", render);
} else {
  document.getElementById("load-error").hidden = false;
}
