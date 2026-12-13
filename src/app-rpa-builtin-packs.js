'use strict';

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

function extractMeetingCode(raw) {
  const s = String(raw || '').trim();
  const urlMatch = s.match(/meeting\.tencent\.com\/(?:dm|p|s)\/([A-Za-z0-9]+)/i);
  const digits = s.replace(/[\s-]+/g, '').match(/(\d{9,12})/);
  if (digits) return digits[1];
  if (urlMatch) return urlMatch[1];
  throw fail('INVALID_MEETING_CODE', '未能识别有效的腾讯会议号（需 9-12 位数字或会议链接）。');
}

function classifyTencentMeeting(info = {}) {
  if (!info.running) return { state: 'not_running', reasons: ['进程未运行'] };
  const ocrTexts = (info.ocrLines || []).map(l => String(l.text || '').trim()).filter(Boolean);
  const axTexts = (info.axElements || [])
    .flatMap(n => [n.title, n.desc, n.value, n.identifier])
    .map(v => String(v || '').trim())
    .filter(Boolean);
  const all = [...ocrTexts, ...axTexts];
  const hasAny = needles => needles.some(n => all.some(t => t.includes(n)));

  if (hasAny(['微信登录', '其他登录方式', 'wemeet://page/guide', '我已阅读并同意'])) {
    return { state: 'login_required', ocrSample: ocrTexts.slice(0, 12) };
  }
  if (hasAny(['结束会议', '离开会议', '解除静音', '共享屏幕', '邀请参会', '安全'])) {
    return { state: 'in_meeting', ocrSample: ocrTexts.slice(0, 12) };
  }
  if (hasAny(['加入会议', '快速会议', '预定会议', '共享屏幕'])) {
    return { state: 'lobby', ocrSample: ocrTexts.slice(0, 12) };
  }
  return { state: 'unknown', ocrSample: ocrTexts.slice(0, 12) };
}

function createBuiltinPacks({ execHelper, externalMeetingManager, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const inspectApp = bundleId => execHelper({ mode: 'inspect', bundleId });
  const runStep = (bundleId, step) => execHelper({ mode: 'exec_step', bundleId, step });

  const tencentPack = {
    bundleId: 'com.tencent.meeting',
    displayName: '腾讯会议',
    actions: [
      {
        actionId: 'check_state',
        source: 'builtin',
        title: '检测腾讯会议运行与登录状态',
        description: '检查腾讯会议客户端是否运行、处于登录页/大厅/会中，以及可用虚拟声卡设备。',
        params: []
      },
      {
        actionId: 'join_meeting',
        source: 'builtin',
        title: '自动唤起并加入腾讯会议',
        description: '根据 9-12 位会议号唤起 wemeet:// 协议进入入会流程；未登录时准确识别登录门槛，已登录时点击加入并可选挂载参会助手。',
        params: [
          { name: 'meetingCode', type: 'string', required: true, description: '腾讯会议号（支持空格分隔如 779 432 9581）' },
          { name: 'attachCopilot', type: 'boolean', required: false, description: '是否在进入会中后挂接 Bot Studio 桌面参会助手' },
          { name: 'mode', type: 'string', required: false, description: 'copilot（静默提词）或 participant（点名开麦）' }
        ]
      },
      {
        actionId: 'open_audio_settings',
        source: 'builtin',
        title: '打开腾讯会议音频设置页',
        description: '打开偏好设置并切换到音频页面，便于核对扬声器与虚拟麦克风设备。',
        params: []
      },
      {
        actionId: 'leave_meeting',
        source: 'builtin',
        title: '安全离开或结束当前会议',
        description: '当腾讯会议处于会中状态时点击离开/结束会议，否则无副作用返回。',
        params: []
      }
    ],
    async execute(actionId, params = {}, context = {}) {
      const bundleId = 'com.tencent.meeting';
      if (actionId === 'check_state') {
        const info = await inspectApp(bundleId);
        const classified = classifyTencentMeeting(info);
        let virtualMics = [];
        try {
          const mgr = typeof externalMeetingManager === 'function' ? externalMeetingManager() : externalMeetingManager;
          if (mgr?.listTargets) {
            const t = await mgr.listTargets();
            virtualMics = (t.outputDevices || []).filter(d => d.isVirtual);
          }
        } catch (_) {}
        return {
          ok: true,
          bundleId,
          actionId,
          ...classified,
          running: info.running,
          pid: info.pid || null,
          windows: info.windows || [],
          urlSchemes: info.urlSchemes || [],
          preferredMicNote: '腾讯会议麦克风菜单中通常可选择 OrayVirtualAudioDevice，自带 WeMeet Audio Device 可能被客户端隐藏。',
          virtualMics
        };
      }

      if (actionId === 'join_meeting') {
        const code = extractMeetingCode(params.meetingCode || params.code || params.text || '');
        let info = await inspectApp(bundleId);
        let preState = classifyTencentMeeting(info);
        if (preState.state === 'in_meeting' && params.forceSwitch !== true) {
          return {
            ok: false,
            blocked: true,
            code: 'TENCENT_MEETING_ALREADY_IN_MEETING',
            bundleId,
            actionId,
            meetingCode: code,
            message: '检测到本机腾讯会议当前正在通话中；为避免打断当前会议，已暂停直接切会。',
            state: preState.state,
            ocrSample: preState.ocrSample
          };
        }
        if (!info.running) {
          await runStep(bundleId, { op: 'launch', timeoutMs: 7000 });
          await sleep(800);
          info = await inspectApp(bundleId);
        }
        // Dismiss stray empty popup sheet if present before opening deep link
        const hasSheetClose = (info.axElements || []).some(n =>
          String(n.identifier || '').includes('closeButton') && (info.windows || []).length > 1
        );
        if (hasSheetClose) {
          await runStep(bundleId, { op: 'ax_press', role: 'AXButton', identifierContains: 'closeButton', clickCenter: true }).catch(() => {});
          await sleep(300);
        }

        const deepLink = /^https?:/i.test(code) ? code : `wemeet://page/inmeeting?meeting_code=${encodeURIComponent(code)}`;
        await runStep(bundleId, { op: 'open_url', url: deepLink, waitMs: 1100 });
        info = await inspectApp(bundleId);
        let classified = classifyTencentMeeting(info);

        if (classified.state === 'login_required') {
          return {
            ok: false,
            blocked: true,
            code: 'TENCENT_MEETING_LOGIN_REQUIRED',
            bundleId,
            actionId,
            meetingCode: code,
            deepLink,
            message: `已唤起腾讯会议（会议号 ${code}），但当前客户端停留在未登录界面，请先完成微信或账号登录后再由 RPA 自动入会。`,
            state: classified.state,
            ocrSample: classified.ocrSample,
            windows: info.windows || []
          };
        }

        if (classified.state !== 'in_meeting') {
          let clickedJoin = false;
          try {
            await runStep(bundleId, { op: 'ax_press', titleContains: '加入会议', clickCenter: true });
            clickedJoin = true;
          } catch (_) {
            try {
              await runStep(bundleId, { op: 'ocr_click', textContains: '加入会议' });
              clickedJoin = true;
            } catch (_) {}
          }
          if (clickedJoin) {
            await sleep(1000);
            info = await inspectApp(bundleId);
            classified = classifyTencentMeeting(info);
          }
        }

        let copilot = null;
        if (params.attachCopilot === true && context.botId) {
          const mgr = typeof externalMeetingManager === 'function' ? externalMeetingManager() : externalMeetingManager;
          if (mgr?.start && mgr?.listTargets) {
            const targets = await mgr.listTargets();
            const targetApp = (targets.apps || []).find(a => a.bundleId === bundleId);
            if (targetApp) {
              const mics = targets.outputDevices || [];
              const preferredMic = mics.find(d => d.uid === 'OrayVirtualAudioDevice_UID') || mics.find(d => d.isVirtual) || null;
              const reqMode = params.mode === 'participant' ? 'participant' : 'copilot';
              copilot = await mgr.start({
                botId: context.botId,
                target: targetApp,
                mode: reqMode,
                outputDeviceUid: reqMode === 'participant' ? (preferredMic?.uid || null) : null,
                allowDefaultSpeaker: false,
                agenda: `会议号 ${code}`
              });
            }
          }
        }

        return {
          ok: true,
          bundleId,
          actionId,
          meetingCode: code,
          deepLink,
          state: classified.state,
          ocrSample: classified.ocrSample,
          copilotAttached: Boolean(copilot),
          copilotSession: copilot
        };
      }

      if (actionId === 'open_audio_settings') {
        let info = await inspectApp(bundleId);
        if (!info.running) {
          await runStep(bundleId, { op: 'launch', timeoutMs: 7000 });
          await sleep(700);
        }
        await runStep(bundleId, { op: 'ax_press', role: 'AXMenuItem', title: '偏好设置', clickCenter: false });
        await sleep(700);
        await runStep(bundleId, { op: 'ax_press', role: 'AXCheckBox', title: '音频', clickCenter: true });
        await sleep(500);
        info = await inspectApp(bundleId);
        return {
          ok: true,
          bundleId,
          actionId,
          windows: info.windows || [],
          ocrSample: (info.ocrLines || []).map(l => l.text).slice(0, 20)
        };
      }

      if (actionId === 'leave_meeting') {
        const info = await inspectApp(bundleId);
        const classified = classifyTencentMeeting(info);
        if (classified.state !== 'in_meeting') {
          return { ok: true, bundleId, actionId, state: classified.state, skipped: true, message: '当前不在会议通话中' };
        }
        try {
          await runStep(bundleId, { op: 'ax_press', titleContains: '离开会议', clickCenter: true });
        } catch (_) {
          await runStep(bundleId, { op: 'ocr_click', textContains: '离开' });
        }
        return { ok: true, bundleId, actionId, leftRequested: true };
      }

      throw fail('APP_RPA_UNKNOWN_ACTION', `腾讯会议预置动作不存在：${actionId}`);
    }
  };

  const calculatorPack = {
    bundleId: 'com.apple.calculator',
    displayName: '计算器',
    actions: [
      {
        actionId: 'evaluate',
        source: 'builtin',
        title: '计算表达式',
        description: '通过 macOS 计算器按键输入四则运算表达式（仅限数字与 +-*/.=），返回计算结果区域 OCR。',
        params: [{ name: 'expression', type: 'string', required: true, description: '例如 125+37=' }]
      }
    ],
    async execute(actionId, params = {}) {
      if (actionId !== 'evaluate') throw fail('APP_RPA_UNKNOWN_ACTION', `计算器预置动作不存在：${actionId}`);
      const expr = String(params.expression || '').replace(/\s+/g, '');
      if (!/^[0-9+\-*/=.]{1,32}$/.test(expr)) {
        throw fail('INVALID_EXPRESSION', '计算器表达式仅支持数字与 +-*/.=');
      }
      const bundleId = 'com.apple.calculator';
      await runStep(bundleId, { op: 'launch', timeoutMs: 5000 });
      await runStep(bundleId, { op: 'activate', timeoutMs: 2000 });
      await sleep(200);
      await runStep(bundleId, { op: 'key_shortcut', key: 'c', modifiers: ['cmd'] }).catch(() => {});
      await runStep(bundleId, { op: 'key_shortcut', key: 'escape', modifiers: [] });
      for (const ch of expr) {
        if (ch === '+') await runStep(bundleId, { op: 'key_shortcut', key: '=', modifiers: ['shift'] });
        else if (ch === '*') await runStep(bundleId, { op: 'key_shortcut', key: '8', modifiers: ['shift'] });
        else await runStep(bundleId, { op: 'key_shortcut', key: ch, modifiers: [] });
        await sleep(50);
      }
      await sleep(250);
      const info = await inspectApp(bundleId);
      return {
        ok: true,
        bundleId,
        actionId,
        expression: expr,
        ocrSample: (info.ocrLines || []).map(l => l.text).slice(0, 10)
      };
    }
  };

  const packs = new Map([
    [tencentPack.bundleId, tencentPack],
    [calculatorPack.bundleId, calculatorPack]
  ]);

  return {
    getPack(bundleId) {
      return packs.get(String(bundleId || '').trim()) || null;
    },
    listPacks() {
      return [...packs.values()].map(p => ({
        bundleId: p.bundleId,
        displayName: p.displayName,
        actions: p.actions.map(a => ({ ...a }))
      }));
    }
  };
}

module.exports = {
  createBuiltinPacks,
  extractMeetingCode,
  classifyTencentMeeting
};
