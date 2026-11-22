'use strict';

// Device display preferences only. This list grants no access to projects,
// files, Bots, or executors; hiding an entry never changes their data.
const SIDEBAR_VIEWS = Object.freeze(['bots', 'projects']);
const LEGACY_SIDEBAR_VIEWS = Object.freeze(['bots', 'projects', 'files']);
const SIDEBAR_SWITCH_STYLES = Object.freeze(['tabs', 'dropdown']);
const SIDEBAR_NAVIGATION_MODES = Object.freeze(['focused', 'views']);

function invalid(field) {
  throw Object.assign(new Error('侧边栏显示偏好无效：' + field), { code: 'SETTINGS_INVALID' });
}
function normalizeSidebarPreferences(source = {}, { partial = false } = {}) {
  const result = {};
  if (Object.hasOwn(source, 'sidebarViews')) {
    const views = source.sidebarViews;
    if (!Array.isArray(views) || views.length < 1 || views.length > LEGACY_SIDEBAR_VIEWS.length ||
        Object.keys(views).length !== views.length || new Set(views).size !== views.length ||
        [...views].some(view => !LEGACY_SIDEBAR_VIEWS.includes(view))) invalid('sidebarViews');
    const normalized = SIDEBAR_VIEWS.filter(view => views.includes(view));
    result.sidebarViews = normalized.length ? normalized : ['bots'];
  } else if (!partial) result.sidebarViews = [...SIDEBAR_VIEWS];
  if (Object.hasOwn(source, 'sidebarSwitchStyle')) {
    if (!SIDEBAR_SWITCH_STYLES.includes(source.sidebarSwitchStyle)) invalid('sidebarSwitchStyle');
    result.sidebarSwitchStyle = source.sidebarSwitchStyle;
  } else if (!partial) result.sidebarSwitchStyle = 'tabs';
  if (Object.hasOwn(source, 'sidebarNavigationMode')) {
    if (!SIDEBAR_NAVIGATION_MODES.includes(source.sidebarNavigationMode)) invalid('sidebarNavigationMode');
    result.sidebarNavigationMode = source.sidebarNavigationMode;
  } else if (!partial) result.sidebarNavigationMode = 'focused';
  if (Object.hasOwn(source, 'workspacePerspectiveExperiment')) {
    if (typeof source.workspacePerspectiveExperiment !== 'boolean') invalid('workspacePerspectiveExperiment');
    result.workspacePerspectiveExperiment = source.workspacePerspectiveExperiment;
  } else if (!partial) result.workspacePerspectiveExperiment = false;
  return result;
}

module.exports = { SIDEBAR_VIEWS, SIDEBAR_SWITCH_STYLES, SIDEBAR_NAVIGATION_MODES, normalizeSidebarPreferences };
