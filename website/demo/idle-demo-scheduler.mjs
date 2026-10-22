/** Idle playback only; the host owns visibility, iframe readiness and content. */
export function createIdleDemoScheduler({
  idleMs = 20000,
  stepMs = 7000,
  scenes = ['brain', 'scout', 'design', 'board'],
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onOpen = () => {},
  onStep = () => Promise.resolve(true),
  onCancel = () => {},
  onChange = () => {},
} = {}) {
  if (!scenes.length || !Number.isFinite(idleMs) || idleMs < 0 || !Number.isFinite(stepMs) || stepMs <= 0) {
    throw new TypeError('Expected scenes, a non-negative idleMs and a positive stepMs');
  }
  scenes = [...scenes];
  const context = { visible: false, pageVisible: true, ready: false, expanded: false, blocked: false, failed: false, allowAutoOpen: true };
  let enabled = true;
  let destroyed = false;
  let epoch = 0;
  let idleSince = now();
  let nextAt = 0;
  let nextScene = 0;
  let scene = null;
  let timer = null;
  let pending = false;
  let opening = false;
  let snapshot;

  function clearScheduled() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  function cancel() {
    epoch += 1;
    clearScheduled();
    pending = false;
    opening = false;
    nextAt = 0;
    idleSince = now();
    onCancel(epoch);
  }

  function publish(phase, reason) {
    const next = { enabled, phase, epoch, scene, reason, idleMs };
    if (JSON.stringify(next) !== JSON.stringify(snapshot)) {
      snapshot = next;
      onChange({ ...snapshot });
    }
  }

  function schedule(delay) {
    const scheduledEpoch = epoch;
    timer = setTimer(() => {
      if (scheduledEpoch !== epoch || destroyed) return;
      timer = null;
      evaluate();
    }, delay);
  }

  function step(mode, index) {
    const stepEpoch = epoch;
    pending = true;
    scene = scenes[index];
    publish('playing', mode);
    if (stepEpoch !== epoch || destroyed) return;
    let result;
    try {
      result = onStep({ scene, epoch: stepEpoch, mode });
    } catch (error) {
      result = Promise.reject(error);
    }
    Promise.resolve(result).then(ack => {
      if (stepEpoch !== epoch || destroyed) return;
      pending = false;
      if (ack !== true) {
        context.blocked = true;
        cancel();
      } else {
        nextScene = (index + 1) % scenes.length;
        nextAt = now() + stepMs;
      }
      evaluate();
    }, () => {
      if (stepEpoch !== epoch || destroyed) return;
      context.failed = true;
      cancel();
      evaluate();
    });
  }

  function evaluate() {
    clearScheduled();
    if (destroyed) return publish('off', 'destroyed');
    if (!enabled) return publish('off', 'disabled');
    if (!context.visible) return publish('paused', 'offscreen');
    if (!context.pageVisible) return publish('paused', 'hidden');
    if (context.failed) return publish('paused', 'failed');
    if (context.blocked) return publish('paused', 'blocked');
    if (!context.expanded && !context.allowAutoOpen) return publish('paused', 'collapsed');
    if (pending) return publish('playing', snapshot.reason);
    if (context.expanded && !context.ready) return publish('loading', 'loading');
    const remaining = Math.max(0, idleSince + idleMs - now());
    if (remaining > 0) {
      schedule(remaining);
      return publish('waiting', 'idle');
    }
    if (!context.expanded) {
      if (opening) return publish('loading', 'loading');
      opening = true;
      const openEpoch = epoch;
      publish('loading', 'loading');
      if (openEpoch !== epoch || !opening || context.expanded) return;
      try {
        onOpen();
      } catch {
        context.failed = true;
        cancel();
        evaluate();
      }
      return;
    }
    opening = false;
    if (nextAt > now()) {
      schedule(nextAt - now());
      return publish('waiting', 'interval');
    }
    step('auto', nextScene);
  }

  function setContext(patch) {
    if (destroyed) return;
    const previous = { ...context };
    const changed = Object.keys(context).filter(key => key in patch && Boolean(patch[key]) !== context[key]);
    if (!changed.length) return;
    for (const key of changed) context[key] = Boolean(patch[key]);
    const stopped = !context.visible || !context.pageVisible || context.blocked || context.failed
      || (!context.expanded && !context.allowAutoOpen)
      || (previous.expanded && !context.expanded)
      || (previous.ready && !context.ready);
    const returned = (!previous.visible && context.visible) || (!previous.pageVisible && context.pageVisible)
      || (previous.blocked && !context.blocked) || (previous.failed && !context.failed);
    if (stopped || returned) cancel();
    evaluate();
  }

  function activity() {
    if (destroyed) return;
    cancel();
    evaluate();
  }

  evaluate();
  return {
    setEnabled(value) {
      if (destroyed || enabled === Boolean(value)) return;
      enabled = Boolean(value);
      cancel();
      evaluate();
    },
    setContext,
    activity,
    choose(value) {
      if (destroyed) return false;
      cancel();
      const index = scenes.indexOf(value);
      if (index < 0 || !context.ready || !context.visible || !context.pageVisible
        || context.blocked || context.failed || !context.expanded) {
        evaluate();
        return false;
      }
      step('manual', index);
      return true;
    },
    reset() {
      if (destroyed) return;
      cancel();
      nextScene = 0;
      scene = null;
      context.ready = context.blocked = context.failed = false;
      evaluate();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cancel();
      evaluate();
    },
    getState: () => ({ ...snapshot }),
  };
}
