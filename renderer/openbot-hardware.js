(function (root) {
  'use strict';

  var document = root.document;
  var state = {
    initialized: false,
    snapshot: null,
    busy: '',
    lastError: '',
    message: '',
    messageState: 'idle',
    request: 0,
    unsubscribe: null,
    visible: false,
    detailsOpen: Object.create(null),
    refreshAfterBusy: false
  };
  var els = {};

  function tr(zh, en, params) {
    return root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function'
      ? root.OpenBotI18n.t(zh, en, params) : zh;
  }

  function node(tag, className, text) {
    var item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined && text !== null) item.textContent = String(text);
    return item;
  }

  function append(parent) {
    for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]);
  }

  function stringValue(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : '';
  }

  function finiteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function apiMethod(name) {
    return root.grokbot && typeof root.grokbot[name] === 'function' ? root.grokbot[name] : null;
  }

  function callApi(name, args) {
    var method = apiMethod(name);
    if (!method) return Promise.reject(new Error('API_UNAVAILABLE'));
    return Promise.resolve().then(function () { return method.apply(root.grokbot, args || []); });
  }

  function button(label, action, id) {
    var item = node('button', 'btn', label);
    item.type = 'button';
    item.dataset.hardwareAction = action;
    if (id) item.id = id;
    return item;
  }

  function icon(container) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    var paths = [
      'M7 4.5h10a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 18V6A1.5 1.5 0 0 1 7 4.5Z',
      'M9 8h6M9 12h6M9 16h2',
      'M3.5 8v2M3.5 14v2M20.5 8v2M20.5 14v2'
    ];
    paths.forEach(function (path) {
      var shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      shape.setAttribute('d', path);
      svg.appendChild(shape);
    });
    container.setAttribute('aria-hidden', 'true');
    container.appendChild(svg);
  }

  function visibleInSettings() {
    var panel = document.getElementById('set-panel-apps');
    var mask = document.getElementById('set-mask');
    return !!(panel && !panel.hidden && mask && !mask.classList.contains('hidden') && !document.hidden);
  }

  function createAvatar(bot) {
    var wrapper = node('span', 'hardware-avatar');
    var avatars = root.OpenBotAvatars;
    var avatarId = bot && stringValue(bot.avatar);
    if (avatarId && avatars && Array.isArray(avatars.ids) && avatars.ids.indexOf(avatarId) >= 0 && typeof avatars.markup === 'function') {
      var template = document.createElement('template');
      template.innerHTML = avatars.markup(bot.avatar, bot.color, { size: 'companion', pose: 'idle' });
      if (template.content.firstElementChild) wrapper.appendChild(template.content.firstElementChild);
    }
    if (!wrapper.firstChild) wrapper.hidden = true;
    wrapper.setAttribute('aria-hidden', 'true');
    return wrapper;
  }

  function formatDate(value) {
    var time = finiteNumber(value);
    if (time === null || !Number.isFinite(new Date(time).getTime())) return tr('未读取', 'Not read');
    try {
      if (root.OpenBotI18n && typeof root.OpenBotI18n.date === 'function') {
        return root.OpenBotI18n.date(time, { dateStyle: 'medium', timeStyle: 'short' });
      }
    } catch (_) { }
    return new Date(time).toLocaleString();
  }

  function formatBytes(value) {
    var bytes = finiteNumber(value);
    if (bytes === null || bytes < 0) return tr('未读取', 'Not read');
    var units = ['B', 'KB', 'MB', 'GB'];
    var amount = bytes;
    var unit = 0;
    while (amount >= 1024 && unit < units.length - 1) {
      amount /= 1024;
      unit++;
    }
    var rounded = Math.round(amount * 10) / 10;
    var number = root.OpenBotI18n && typeof root.OpenBotI18n.number === 'function'
      ? root.OpenBotI18n.number(rounded, { maximumFractionDigits: 1 }) : String(rounded);
    return number + ' ' + units[unit];
  }

  function unknown(value) {
    if (value === null || value === undefined || value === '') return tr('未读取', 'Not read');
    if (typeof value === 'number' && !Number.isFinite(value)) return tr('未读取', 'Not read');
    if (typeof value !== 'string' && typeof value !== 'number') return tr('未读取', 'Not read');
    return String(value);
  }

  function setFeedback(message, tone) {
    state.message = message || '';
    state.messageState = tone || 'idle';
    if (!els.message) return;
    els.message.textContent = state.message;
    els.message.dataset.state = state.messageState;
  }

  function validSnapshot(value) {
    return !!value && typeof value === 'object' && typeof value.available === 'boolean' && Array.isArray(value.devices);
  }

  function unwrapSnapshot(value) {
    if (value && value.ok === false) {
      var failure = new Error('REQUEST_FAILED');
      failure.code = value.code || 'REQUEST_FAILED';
      throw failure;
    }
    var snapshot = value && value.snapshot ? value.snapshot : value;
    if (!validSnapshot(snapshot)) throw new Error('INVALID_SNAPSHOT');
    return snapshot;
  }

  function rememberDetails() {
    if (!els.content) return;
    Array.prototype.forEach.call(els.content.querySelectorAll('details[data-hardware-details]'), function (item) {
      state.detailsOpen[item.dataset.hardwareDetails] = item.open;
    });
  }

  function captureActionFocus() {
    var active = document.activeElement;
    if (!active) return null;
    if (active.dataset && active.dataset.hardwareAction) {
      return { type: 'action', action: active.dataset.hardwareAction, deviceId: active.dataset.deviceId || '' };
    }
    if (active.tagName === 'SUMMARY' && active.parentElement && active.parentElement.dataset.hardwareDetails) {
      return { type: 'summary', key: active.parentElement.dataset.hardwareDetails };
    }
    return null;
  }

  function restoreActionFocus(info) {
    if (!info || !els.host) return;
    if (info.type === 'summary') {
      var details = els.host.querySelectorAll('details[data-hardware-details]');
      for (var d = 0; d < details.length; d++) {
        if (details[d].dataset.hardwareDetails === info.key) {
          try { details[d].querySelector('summary').focus({ preventScroll: true }); } catch (_) { details[d].querySelector('summary').focus(); }
          return;
        }
      }
    }
    var items = els.host.querySelectorAll('[data-hardware-action]');
    for (var i = 0; i < items.length; i++) {
      if (info.type === 'action' && items[i].dataset.hardwareAction === info.action && (items[i].dataset.deviceId || '') === info.deviceId) {
        try { items[i].focus({ preventScroll: true }); } catch (_) { items[i].focus(); }
        return;
      }
    }
  }

  function setDetailsOpen(details, key) {
    details.dataset.hardwareDetails = key;
    details.open = state.detailsOpen[key] === true;
    return details;
  }

  function fact(label, value, note) {
    var wrapper = node('div', 'hardware-fact');
    var term = node('dt', '', label);
    var description = node('dd', '', value);
    append(wrapper, term, description);
    if (note) wrapper.appendChild(node('p', 'hardware-fact-note', note));
    return wrapper;
  }

  function wirelessName(id) {
    if (id === 'wifi-2.4') return 'Wi-Fi 2.4 GHz';
    if (id === 'ble5') return 'Bluetooth LE 5';
    return tr('其他无线能力', 'Other wireless capability');
  }

  function runtimeState(value) {
    var known = Object.create(null);
    known.wifi_configuring = tr('等待 Wi-Fi 配网', 'Waiting for Wi-Fi setup');
    known.wifi_connected = tr('Wi-Fi 已连接', 'Wi-Fi connected');
    known.wifi_disconnected = tr('Wi-Fi 未连接', 'Wi-Fi not connected');
    known.starting = tr('设备启动中', 'Device starting');
    known.running = tr('运行中', 'Running');
    known.idle = tr('待机', 'Idle');
    known.error = tr('设备报告错误', 'Device reported an error');
    return Object.prototype.hasOwnProperty.call(known, value) ? known[value] : tr('未读取', 'Not read');
  }

  function runtimeObservationNote(runtime, field) {
    var observedAt = runtime ? finiteNumber(runtime[field]) : null;
    if (observedAt === null && runtime) observedAt = finiteNumber(runtime.observedAt);
    return observedAt !== null
      ? tr('最近观测 {time} · 非实时', 'Last observed {time} · not live', { time: formatDate(observedAt) })
      : tr('非实时观测', 'Not a live reading');
  }

  function infoDisclosure(device) {
    var details = setDetailsOpen(node('details', 'hardware-info'), 'info:' + device.id);
    var summary = node('summary', '', tr('硬件、固件与能力', 'Hardware, firmware and capabilities'));
    details.appendChild(summary);
    var body = node('div', 'hardware-info-body');
    var info = device.info;
    if (!info || typeof info !== 'object') {
      body.appendChild(node('p', 'hardware-empty-info', tr(
        '尚未读取设备探测信息。可读取设备状态，或导入已有探测报告。',
        'No device details have been read. Read the device status or import an existing probe report.'
      )));
    } else {
      var facts = node('dl', 'hardware-facts');
      append(facts,
        fact(tr('芯片', 'Chip'), unknown(info.chip)),
        fact(tr('板型', 'Board'), unknown(info.board)),
        fact(tr('固件', 'Firmware'), unknown(info.firmware)),
        fact(tr('Flash', 'Flash'), formatBytes(info.flashBytes)),
        fact(tr('PSRAM', 'PSRAM'), formatBytes(info.psramBytes)),
        fact(tr('资源空间', 'Asset space'), formatBytes(info.assetsBytes)));

      var screen = info.screen && typeof info.screen === 'object' ? info.screen : null;
      var screenText = screen
        ? unknown(screen.controller) + ' · ' + (screen.width && screen.height ? screen.width + ' × ' + screen.height : tr('尺寸未读取', 'Size not read'))
        : tr('未读取', 'Not read');
      var screenNote = screen && screen.evidence === 'reference'
        ? tr('同板型源码参考，非设备查询', 'Reference from the same board source; not queried from this device')
        : screen && screen.evidence === 'observed'
          ? tr('设备已报告', 'Reported by the device') : '';
      facts.appendChild(fact(tr('屏幕', 'Display'), screenText, screenNote));
      facts.appendChild(fact(tr('摄像头', 'Camera'), unknown(info.camera)));
      facts.appendChild(fact(tr('音频', 'Audio'), unknown(info.audio)));

      var wireless = Array.isArray(info.wireless) && info.wireless.length
        ? info.wireless.map(function (item) {
          return wirelessName(item) + ' · ' + tr('支持 · 连接状态未读取', 'Supported · connection state not read');
        }).join('；')
        : tr('未读取', 'Not read');
      facts.appendChild(fact(tr('无线能力', 'Wireless'), wireless));

      body.appendChild(facts);

      var source = device.infoSource === 'imported-probe'
        ? tr('导入的探测记录', 'Imported probe report')
        : device.infoSource === 'serial-log'
          ? tr('串口读取记录', 'Serial reading') : tr('来源未读取', 'Source not read');
      body.appendChild(node('p', 'hardware-observed', tr(
        '信息来源：{source} · 最近观测：{time} · 非实时',
        'Source: {source} · Last observed: {time} · not live',
        { source: source, time: formatDate(device.infoObservedAt) }
      )));
    }
    var runtime = device.runtime && typeof device.runtime === 'object' ? device.runtime : null;
    var runtimeFacts = node('dl', 'hardware-facts hardware-runtime-facts');
    runtimeFacts.appendChild(fact(
      tr('运行状态', 'Runtime state'),
      runtime ? runtimeState(runtime.state) : tr('未读取', 'Not read'),
      runtime ? runtimeObservationNote(runtime, 'stateObservedAt') : ''
    ));
    runtimeFacts.appendChild(fact(
      tr('网络地址（最近读取）', 'Network address (last read)'),
      runtime && stringValue(runtime.ipAddress) ? stringValue(runtime.ipAddress) : tr('未读取', 'Not read'),
      runtime ? runtimeObservationNote(runtime, 'ipObservedAt') : ''
    ));
    if (runtime && finiteNumber(runtime.freeSramBytes) !== null) {
      runtimeFacts.appendChild(fact(
        tr('可用 SRAM', 'Free SRAM'),
        formatBytes(runtime.freeSramBytes),
        runtimeObservationNote(runtime, 'freeSramObservedAt')
      ));
    }
    body.appendChild(runtimeFacts);
    details.appendChild(body);
    return details;
  }

  function serialLabel(device) {
    var serial = device.serial && typeof device.serial === 'object' ? device.serial : {};
    var status = serial.status;
    if (state.busy === 'probe:' + device.id || status === 'reading') return { label: tr('正在读取…', 'Reading…'), tone: 'pending' };
    if (status === 'ok') return { label: tr('读取完成', 'Read complete'), tone: 'ok' };
    if (status === 'silent') return { label: tr('设备未回应', 'No response from device'), tone: 'error' };
    if (status === 'busy') return { label: tr('串口正忙', 'Serial port busy'), tone: 'error' };
    if (status === 'error') {
      var errorText = stringValue(serial.error || '');
      var busyError = /busy|in use|EBUSY|resource busy/i.test(errorText);
      return busyError
        ? { label: tr('串口正忙', 'Serial port busy'), tone: 'error' }
        : { label: tr('读取失败', 'Read failed'), tone: 'error' };
    }
    return { label: tr('尚未读取', 'Not checked'), tone: 'idle' };
  }

  function deviceRow(device) {
    var row = node('article', 'hardware-device');
    var main = node('div', 'hardware-device-main');
    var top = node('div', 'hardware-device-title-row');
    var identity = [stringValue(device.manufacturer), stringValue(device.product)].filter(Boolean).join(' ');
    var name = identity || stringValue(device.name) || tr('USB 串口设备', 'USB serial device');
    var title = node('h5', 'hardware-device-name', name);
    title.title = name;
    var connected = device.connected === true;
    var stateLabel = device.connected === true
      ? tr('已连接', 'Connected')
      : device.connected === false ? tr('离线', 'Offline') : tr('连接状态未读取', 'Connection state not read');
    var stateBadge = node('span', 'hardware-device-status', stateLabel);
    stateBadge.dataset.state = device.connected === true ? 'connected' : device.connected === false ? 'offline' : 'unknown';
    append(top, title, stateBadge);
    main.appendChild(top);

    var metaParts = [];
    if (stringValue(device.name) && identity && device.name.trim() !== identity) metaParts.push(stringValue(device.name));
    metaParts.push(tr('USB 串口', 'USB serial'));
    main.appendChild(node('p', 'hardware-device-meta', metaParts.join(' · ')));
    var port = stringValue(device.port);
    var portText = port || tr('未读取', 'Not read');
    var portLine = node('p', 'hardware-port', tr('端口：{port}', 'Port: {port}', { port: portText }));
    if (port) portLine.title = port;
    main.appendChild(portLine);
    if (device.connected === false && finiteNumber(device.lastSeenAt) !== null) {
      main.appendChild(node('p', 'hardware-last-seen', tr(
        '最近发现：{time}', 'Last seen: {time}', { time: formatDate(device.lastSeenAt) }
      )));
    }

    var read = serialLabel(device);
    var serial = device.serial && typeof device.serial === 'object' ? device.serial : {};
    var serialText = read.label;
    if (finiteNumber(serial.checkedAt) !== null) {
      serialText += ' · ' + tr('最近读取 {time}', 'Last read {time}', { time: formatDate(serial.checkedAt) });
    }
    if (read.tone === 'ok' && finiteNumber(serial.bytes) !== null) {
      serialText += ' · ' + tr('收到 {count} 字节', 'Received {count} bytes', { count: serial.bytes });
    }
    if (read.tone === 'error' && (serial.status === 'busy' || /busy|in use|EBUSY|resource busy/i.test(String(serial.error || '')))) {
      serialText += ' · ' + tr('关闭其他串口工具后重试', 'Close other serial tools and retry');
    }
    main.appendChild(node('p', 'hardware-serial-state', serialText)).dataset.state = read.tone;
    var sync = device.sync && typeof device.sync === 'object' ? device.sync : null;
    var voice = device.voice && typeof device.voice === 'object' ? device.voice : null;
    var screenState = sync && sync.status === 'needs-firmware'
      ? tr('形象同步未接通，待设备协议验证', 'Image sync is not connected; device protocol verification is pending')
      : tr('屏幕同步状态未读取', 'Screen sync state not read');
    var voiceState = voice && voice.status === 'needs-bridge'
      ? tr('语音对话待接入', 'Voice conversation awaiting connection')
      : tr('语音状态未读取', 'Voice state not read');
    var syncLine = node('p', 'hardware-device-sync', screenState + ' · ' + voiceState);
    syncLine.dataset.state = sync && sync.status === 'needs-firmware' || voice && voice.status === 'needs-bridge' ? 'pending' : 'unknown';
    main.appendChild(syncLine);
    if (sync && sync.status === 'needs-firmware') {
      main.appendChild(node('p', 'hardware-sync-note', tr(
        '当前屏幕动画未同步到设备。',
        'Screen animation is not currently synced to the device.'
      )));
    }
    row.appendChild(main);

    var actions = node('div', 'hardware-device-actions');
    var reading = state.busy === 'probe:' + device.id || (device.serial && device.serial.status === 'reading');
    var readButton = button(reading ? tr('正在读取…', 'Reading…') : tr('读取状态', 'Read status'), 'probe');
    readButton.dataset.deviceId = String(device.id || '');
    readButton.disabled = !connected || !!state.busy || reading || !!(state.snapshot && state.snapshot.checking);
    readButton.setAttribute('aria-label', tr('读取 {name} 状态', 'Read status for {name}', { name: name }));
    readButton.title = connected ? tr('只读探测此 USB 串口设备', 'Read this USB serial device') : tr('设备连接后可读取状态', 'Read status when the device is connected');
    actions.appendChild(readButton);
    row.appendChild(actions);
    row.appendChild(infoDisclosure(device));
    return row;
  }

  function companionSection(snapshot) {
    var section = node('section', 'hardware-companion');
    var heading = node('h4', '', tr('Bot 分身', 'BOT avatar'));
    var companion = snapshot && snapshot.companion && typeof snapshot.companion === 'object' ? snapshot.companion : null;
    var bot = companion && companion.bot && typeof companion.bot === 'object' ? companion.bot : null;
    var row = node('div', 'hardware-companion-row');
    row.appendChild(createAvatar(bot));
    var identity = node('div', 'hardware-companion-identity');
    identity.appendChild(node('span', 'hardware-target-label', tr('当前目标 Bot', 'Current target Bot')));
    var details = node('div', 'hardware-companion-details');
    var name = bot && stringValue(bot.name) ? stringValue(bot.name) : tr('尚未设置', 'Not set');
    var nameNode = node('strong', 'hardware-companion-name', name);
    nameNode.title = name;
    var presence = companion && companion.presence && typeof companion.presence === 'object' ? companion.presence : null;
    var presenceText = presence && stringValue(presence.label)
      ? stringValue(presence.label)
      : companion && companion.enabled === true
        ? tr('状态未读取', 'Status not read')
        : companion && companion.enabled === false
          ? tr('未启用', 'Not enabled') : tr('尚未读取', 'Not checked');
    append(details, nameNode, node('span', 'hardware-presence', presenceText));
    identity.appendChild(details);
    append(row, identity);
    section.appendChild(heading);
    section.appendChild(row);

    var rule = node('div', 'hardware-sync-rule');
    var ruleLabel = node('span', 'hardware-sync-label', tr('设备目标', 'Device target'));
    var ruleValue = node('strong', 'hardware-sync-policy', tr('跟随桌面伙伴（默认）', 'Follow desktop companion (default)'));
    append(rule, ruleLabel, ruleValue);
    section.appendChild(rule);
    section.appendChild(node('p', 'hardware-companion-note', tr(
      '设备端对话尚待接入；接入后将沿用此 Bot 的身份、上下文与记忆。',
      'Device conversations are not connected yet. Once connected, they will use this Bot’s identity, context and memory.'
    )));
    return section;
  }

  function emptyState(snapshot) {
    if (state.busy === 'status' || state.busy === 'refresh' || (snapshot && snapshot.checking)) {
      return node('p', 'hardware-empty', tr('正在检查 USB 串口设备…', 'Checking USB serial devices…'));
    }
    if (state.lastError || !snapshot || snapshot.error || snapshot.available !== true) {
      return node('p', 'hardware-empty hardware-empty-error', state.lastError || snapshot && snapshot.error
        ? tr('无法读取 USB 设备状态。请重试。', 'Could not read USB device status. Try again.')
        : tr('硬件发现暂不可用。请稍后重试。', 'Hardware discovery is temporarily unavailable. Try again later.'));
    }
    return node('p', 'hardware-empty', tr(
      '未发现设备。连接 ESP32 等 USB 串口设备后会显示在这里。',
      'No devices found. ESP32 and other USB serial devices will appear here when connected.'
    ));
  }

  function renderContent() {
    if (!els.content) return;
    rememberDetails();
    var focus = captureActionFocus();
    var snapshot = state.snapshot;
    var fragment = document.createDocumentFragment();
    fragment.appendChild(companionSection(snapshot));

    var devicesSection = node('section', 'hardware-devices');
    var headingRow = node('div', 'hardware-section-heading');
    var deviceHeading = node('h4', '', tr('USB 串口设备', 'USB serial devices'));
    var devices = snapshot && Array.isArray(snapshot.devices) ? snapshot.devices : [];
    var count = node('span', 'hardware-device-count', tr('{count} 项记录', '{count} records', { count: devices.length }));
    append(headingRow, deviceHeading, count);
    devicesSection.appendChild(headingRow);

    if (!devices.length) devicesSection.appendChild(emptyState(snapshot));
    else {
      var list = node('div', 'hardware-device-list');
      devices.forEach(function (device) {
        if (device && typeof device === 'object') list.appendChild(deviceRow(device));
      });
      devicesSection.appendChild(list);
      if (snapshot && (snapshot.error || snapshot.available === false || state.lastError)) {
        devicesSection.appendChild(node('p', 'hardware-list-note', tr(
          '设备发现遇到问题；仍显示最近已知设备记录。',
          'Discovery encountered a problem; recently known device records are still shown.'
        )));
      }
    }
    fragment.appendChild(devicesSection);

    var importDetails = setDetailsOpen(node('details', 'hardware-import'), 'import');
    importDetails.appendChild(node('summary', '', tr('导入探测信息', 'Import probe information')));
    var importBody = node('div', 'hardware-import-body');
    importBody.appendChild(node('p', 'hardware-import-note', tr(
      '选择已有的设备探测报告，补充硬件、固件与能力记录。',
      'Choose an existing device probe report to add hardware, firmware and capability details.'
    )));
    els.import = button(state.busy === 'import' ? tr('正在导入…', 'Importing…') : tr('选择报告…', 'Choose report…'), 'import', 'hardware-import-button');
    els.import.disabled = !!state.busy;
    importBody.appendChild(els.import);
    importDetails.appendChild(importBody);
    fragment.appendChild(importDetails);

    els.content.replaceChildren(fragment);
    restoreActionFocus(focus);
  }

  function renderHeader() {
    if (!els.status) return;
    var snapshot = state.snapshot;
    var checking = !!state.busy || !!(snapshot && snapshot.checking);
    var connected = snapshot && Array.isArray(snapshot.devices)
      ? snapshot.devices.filter(function (device) { return device && device.connected === true; }).length : 0;
    if (checking) {
      els.status.textContent = tr('检查中', 'Checking');
      els.status.dataset.state = 'pending';
    } else if (state.lastError || (snapshot && snapshot.error)) {
      els.status.textContent = tr('需检查', 'Needs attention');
      els.status.dataset.state = 'error';
    } else if (!snapshot) {
      els.status.textContent = tr('尚未读取', 'Not checked');
      els.status.dataset.state = 'idle';
    } else if (snapshot.available !== true) {
      els.status.textContent = tr('暂不可用', 'Unavailable');
      els.status.dataset.state = 'error';
    } else if (connected) {
      els.status.textContent = tr('{count} 个已连接', '{count} connected', { count: connected });
      els.status.dataset.state = 'connected';
    } else if (snapshot.devices && snapshot.devices.length) {
      els.status.textContent = tr('设备离线', 'Devices offline');
      els.status.dataset.state = 'offline';
    } else {
      els.status.textContent = tr('未发现设备', 'No devices found');
      els.status.dataset.state = 'idle';
    }
    if (els.refresh) {
      els.refresh.disabled = !!state.busy || !!(snapshot && snapshot.checking);
      els.refresh.textContent = state.busy === 'refresh' || state.busy === 'status' || (snapshot && snapshot.checking)
        ? tr('正在刷新 USB 串口…', 'Refreshing USB serial…') : tr('刷新 USB 串口', 'Refresh USB serial');
    }
    if (els.checkedAt) {
      els.checkedAt.textContent = snapshot && finiteNumber(snapshot.checkedAt) !== null
        ? tr('最近检查：{time}', 'Last checked: {time}', { time: formatDate(snapshot.checkedAt) })
        : tr('最近检查：未读取', 'Last checked: not read');
    }
  }

  function render() {
    renderHeader();
    renderContent();
    if (els.message) {
      els.message.textContent = state.message;
      els.message.dataset.state = state.messageState;
    }
  }

  function build() {
    var host = document.getElementById('hardware-root');
    if (!host || state.initialized) return false;
    state.initialized = true;
    els.host = host;
    host.replaceChildren();
    var section = document.getElementById('hardware-section');
    if (section) section.classList.add('apps-card', 'apps-hardware-card');

    var header = node('header', 'hardware-header');
    var mark = node('span', 'hardware-icon');
    icon(mark);
    var heading = node('div', 'hardware-heading');
    var titleRow = node('div', 'hardware-title-row');
    var title = node('h3', '', tr('USB 串口设备', 'USB serial devices'));
    title.id = 'hardware-title';
    els.status = node('span', 'hardware-status', tr('尚未读取', 'Not checked'));
    els.status.id = 'hardware-status';
    els.status.dataset.state = 'idle';
    els.refresh = button(tr('刷新 USB 串口', 'Refresh USB serial'), 'refresh', 'hardware-usb-refresh');
    els.refresh.setAttribute('aria-label', tr('刷新 USB 串口设备', 'Refresh USB serial devices'));
    var statusWrap = node('div', 'hardware-status-wrap');
    append(statusWrap, els.status, els.refresh);
    append(titleRow, title, statusWrap);
    heading.appendChild(titleRow);
    heading.appendChild(node('p', 'hardware-description', tr(
      '查看 ESP32 等 USB 串口设备。读取状态为 115200 被动读取，不重置或刷写。',
      'View ESP32 and other USB serial devices. Status reads passively at 115200 baud without resetting or flashing.'
    )));
    els.checkedAt = node('p', 'hardware-checked-at', tr('最近检查：未读取', 'Last checked: not read'));
    heading.appendChild(els.checkedAt);
    append(header, mark, heading);
    host.appendChild(header);

    els.message = node('p', 'hardware-message');
    els.message.id = 'hardware-message';
    els.message.setAttribute('role', 'status');
    els.message.setAttribute('aria-live', 'polite');
    els.message.setAttribute('aria-atomic', 'true');
    host.appendChild(els.message);
    els.content = node('div', 'hardware-content');
    host.appendChild(els.content);

    host.addEventListener('click', onClick);
    setFeedback(apiMethod('hardwareStatus')
      ? tr('打开此页时读取 USB 硬件状态。', 'USB hardware status is read when this page opens.')
      : tr('此功能需要更新后的 OpenBot 桌面版。', 'This feature requires an updated OpenBot desktop app.'),
    apiMethod('hardwareStatus') ? 'idle' : 'error');
    render();
    watchVisibility();
    subscribeChanges();
    return true;
  }

  function errorKind(error) {
    var code = String(error && error.code || '');
    var message = String(error && error.message || '');
    if (/BUSY|EBUSY|PORT_IN_USE/i.test(code) || /busy|in use|EBUSY|resource busy/i.test(message)) return 'busy';
    if (/TIMEOUT|TIMED_OUT/i.test(code) || /timed? out|timeout/i.test(message)) return 'timeout';
    if (/DISCONNECT|NOT_FOUND|DEVICE_GONE/i.test(code) || /disconnect|not found|device gone/i.test(message)) return 'offline';
    if (code === 'API_UNAVAILABLE') return 'unavailable';
    return 'error';
  }

  function failureMessage(action, error) {
    var kind = errorKind(error);
    if (action.indexOf('probe:') === 0 && kind === 'busy') return tr(
      '串口当前被占用。关闭其他串口工具后重试。',
      'The serial port is in use. Close other serial tools and retry.'
    );
    if (action.indexOf('probe:') === 0 && kind === 'offline') return tr(
      '设备已断开。刷新设备列表后重试。',
      'The device disconnected. Refresh the device list and retry.'
    );
    if (action.indexOf('probe:') === 0 && kind === 'timeout') return tr(
      '读取超时。请确认设备仍连接后重试。',
      'The device read timed out. Check that it is still connected and retry.'
    );
    if (kind === 'unavailable') return tr(
      '此功能需要更新后的 OpenBot 桌面版。',
      'This feature requires an updated OpenBot desktop app.'
    );
    if (action === 'import') return tr(
      '无法导入探测信息。请选择有效的设备报告后重试。',
      'Could not import the probe information. Choose a valid device report and retry.'
    );
    if (action === 'refresh') return tr(
      '无法刷新 USB 设备列表。请重试。',
      'Could not refresh the USB device list. Try again.'
    );
    if (action.indexOf('probe:') === 0) return tr(
      '读取设备状态失败。请确认设备仍连接后重试。',
      'Could not read device status. Check that the device is connected and retry.'
    );
    return tr('无法读取硬件状态。请重试。', 'Could not read hardware status. Try again.');
  }

  function applySnapshot(snapshot) {
    state.snapshot = snapshot;
    state.lastError = '';
    render();
  }

  function snapshotFeedback(snapshot, successText) {
    if (snapshot.error || snapshot.available !== true) {
      state.lastError = tr('硬件发现暂不可用。仍保留最近已知设备记录。', 'Hardware discovery is unavailable. Recently known device records were kept.');
      setFeedback(state.lastError, 'error');
    } else setFeedback(successText, 'ok');
  }

  function finishBusy(action) {
    if (state.busy === action) state.busy = '';
    render();
    if (!visibleInSettings()) return;
    if (state.refreshAfterBusy) {
      state.refreshAfterBusy = false;
      readStatus();
    }
  }

  function requestSnapshot(method, action, args, successText) {
    if (state.busy) return Promise.resolve();
    state.busy = action;
    state.lastError = '';
    var request = ++state.request;
    setFeedback(action === 'status'
      ? tr('正在读取 USB 硬件状态…', 'Reading USB hardware status…')
      : tr('正在刷新 USB 设备列表…', 'Refreshing the USB device list…'), 'pending');
    render();
    return callApi(method, args).then(function (result) {
      if (request !== state.request || !visibleInSettings()) return;
      var snapshot = unwrapSnapshot(result);
      applySnapshot(snapshot);
      snapshotFeedback(snapshot, successText);
    }).catch(function (error) {
      if (request !== state.request) return;
      state.lastError = failureMessage(action, error);
      setFeedback(state.lastError, 'error');
      render();
    }).then(function () {
      finishBusy(action);
    });
  }

  function readStatus() {
    return requestSnapshot('hardwareStatus', 'status', [], tr('硬件状态已读取。', 'Hardware status was read.'));
  }

  function refresh() {
    return requestSnapshot('hardwareRefresh', 'refresh', [], tr('设备列表已刷新。', 'Device list refreshed.'));
  }

  function probeMessage(snapshot, deviceId) {
    var device = snapshot && Array.isArray(snapshot.devices)
      ? snapshot.devices.find(function (item) { return item && String(item.id || '') === String(deviceId); }) : null;
    var status = device && device.serial && device.serial.status;
    if (status === 'ok') return { text: tr('设备状态已读取。', 'Device status was read.'), tone: 'ok' };
    if (status === 'silent') return { text: tr('设备未回应；保留最近已知信息。', 'The device did not respond; recently known information was kept.'), tone: 'error' };
    if (status === 'busy') return { text: tr('串口当前被占用。关闭其他串口工具后重试。', 'The serial port is in use. Close other serial tools and retry.'), tone: 'error' };
    if (status === 'error') return { text: tr('读取设备状态失败。请确认设备仍连接后重试。', 'Could not read device status. Check that the device is connected and retry.'), tone: 'error' };
    return { text: tr('探测已结束；设备没有报告可读状态。', 'The probe ended without a readable device status.'), tone: 'idle' };
  }

  function probe(deviceId) {
    if (state.busy) return Promise.resolve();
    var action = 'probe:' + deviceId;
    state.busy = action;
    state.lastError = '';
    var request = ++state.request;
    setFeedback(tr('正在读取设备状态…', 'Reading device status…'), 'pending');
    render();
    return callApi('hardwareProbe', [deviceId]).then(function (result) {
      if (request !== state.request || !visibleInSettings()) return;
      var snapshot = unwrapSnapshot(result);
      applySnapshot(snapshot);
      var feedback = probeMessage(snapshot, deviceId);
      setFeedback(feedback.text, feedback.tone);
    }).catch(function (error) {
      if (request !== state.request) return;
      state.lastError = failureMessage(action, error);
      setFeedback(state.lastError, 'error');
      render();
    }).then(function () {
      finishBusy(action);
    });
  }

  function importReport() {
    if (state.busy) return Promise.resolve();
    var action = 'import';
    state.busy = action;
    state.lastError = '';
    var request = ++state.request;
    setFeedback(tr('选择设备探测报告…', 'Choose a device probe report…'), 'pending');
    render();
    return callApi('hardwareImportReport').then(function (result) {
      if (request !== state.request || !visibleInSettings()) return;
      if (result && result.ok === false) {
        var failure = new Error('REQUEST_FAILED');
        failure.code = result.code || 'REQUEST_FAILED';
        throw failure;
      }
      if (result && result.canceled === true) {
        setFeedback(tr('已取消导入，现有设备信息未更改。', 'Import canceled. Existing device information was kept.'), 'idle');
        return;
      }
      if (result && result.snapshot) {
        var imported = unwrapSnapshot(result.snapshot);
        applySnapshot(imported);
        snapshotFeedback(imported, tr('探测信息已导入并刷新。', 'Probe information was imported and refreshed.'));
        return;
      }
      return callApi('hardwareStatus').then(function (value) {
        if (request !== state.request || !visibleInSettings()) return;
        var updated = unwrapSnapshot(value);
        applySnapshot(updated);
        snapshotFeedback(updated, tr('探测信息已导入并刷新。', 'Probe information was imported and refreshed.'));
      });
    }).catch(function (error) {
      if (request !== state.request) return;
      state.lastError = failureMessage(action, error);
      setFeedback(state.lastError, 'error');
      render();
    }).then(function () {
      finishBusy(action);
    });
  }

  function onClick(event) {
    var target = event.target && event.target.closest ? event.target.closest('[data-hardware-action]') : null;
    if (!target || target.disabled || !els.host.contains(target)) return;
    var action = target.dataset.hardwareAction;
    if (action === 'refresh') refresh();
    else if (action === 'probe' && target.dataset.deviceId) probe(target.dataset.deviceId);
    else if (action === 'import') importReport();
  }

  function eventSnapshot(payload) {
    if (validSnapshot(payload)) return payload;
    if (payload && validSnapshot(payload.snapshot)) return payload.snapshot;
    return null;
  }

  function subscribeChanges() {
    var method = apiMethod('onHardwareChanged');
    if (!method || state.unsubscribe) return;
    try {
      var off = method.call(root.grokbot, function (payload) {
        if (!visibleInSettings()) return;
        if (state.busy) {
          state.refreshAfterBusy = true;
          return;
        }
        var snapshot = eventSnapshot(payload);
        if (snapshot) {
          state.request++;
          applySnapshot(snapshot);
        } else readStatus();
      });
      if (typeof off === 'function') state.unsubscribe = off;
    } catch (_) { state.unsubscribe = null; }
    if (state.unsubscribe) root.addEventListener('pagehide', unsubscribeChanges, { once: true });
  }

  function unsubscribeChanges() {
    if (typeof state.unsubscribe === 'function') {
      try { state.unsubscribe(); } catch (_) { }
    }
    state.unsubscribe = null;
  }

  function watchVisibility() {
    var panel = document.getElementById('set-panel-apps');
    var mask = document.getElementById('set-mask');
    if (!panel) return;
    var wasVisible = visibleInSettings();
    state.visible = wasVisible;
    if (wasVisible) readStatus();
    function onChange() {
      var visible = visibleInSettings();
      if (visible && !wasVisible) {
        state.request++;
        readStatus();
      }
      if (!visible && wasVisible) {
        state.request++;
        state.busy = '';
        state.refreshAfterBusy = false;
        render();
      }
      wasVisible = visible;
      state.visible = visible;
    }
    if (typeof root.MutationObserver === 'function') {
      var observer = new root.MutationObserver(onChange);
      observer.observe(panel, { attributes: true, attributeFilter: ['hidden'] });
      if (mask) observer.observe(mask, { attributes: true, attributeFilter: ['class', 'hidden'] });
    }
    document.addEventListener('visibilitychange', onChange);
  }

  function init() {
    if (!state.initialized && document.getElementById('hardware-root')) build();
  }

  function start() {
    Promise.resolve(root.OpenBotI18n && root.OpenBotI18n.ready).then(init);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})(window);
