const $ = id => document.getElementById(id);
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const messages = { INVITE_EXPIRED:'通话链接已使用或过期，请重新生成。', LINE_BUSY:'已有一通通话，请稍后再试。', CALL_EXPIRED:'通话已结束或到期，请重新生成链接。', TURN_BUSY:'上一个回答尚未结束。', SERVICE_ERROR:'Bot Studio 暂时不可用，请在本机检查服务。', CALL_TURN_LIMIT:'本次通话已达60轮，请重新连接。' };
let invitation = location.hash.slice(1), token = '', recognition, state = 'idle', epoch = 0;
let expiresAt = 0, finalText = '', finalTimer, restartTimer, noStarts = 0, paused = false;
// Keep the invitation fragment until explicit connection so a Feishu webview
// can open the original link in the system browser. No call tokens in storage.
function status(text, error = false) { $('status').textContent = text; $('status').classList.toggle('error', error); }
function controls(active) { $('join').hidden = active; for (const id of ['mute','interrupt','hangup']) $(id).hidden = !active; }
async function api(route, body) {
  const res = await fetch('/voice/api/' + route, { method: body === undefined ? 'GET' : 'POST', headers: { ...(body === undefined ? {} : { 'Content-Type':'application/json' }), ...(token ? { Authorization:'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const data = await res.json(); if (!res.ok) throw Object.assign(Error(messages[data.error] || '连接失败，请检查 Bot Studio 和网络。'), { code:data.error }); return data;
}
function add(who, text) { const row = document.createElement('article'), name = document.createElement('strong'), content = document.createElement('p'); name.textContent = who; content.textContent = text; row.append(name, content); $('transcript').append(row); row.scrollIntoView({ block:'nearest', behavior:'smooth' }); }
function stopAudio() { clearTimeout(finalTimer); clearTimeout(restartTimer); finalText = ''; $('interim').textContent = ''; if (recognition) { const old = recognition; recognition = null; old.onend = old.onresult = old.onerror = old.onstart = null; try { old.abort(); } catch {} } window.speechSynthesis?.cancel(); }
function ready() { state = 'paused'; paused = true; $('mute').textContent = '继续说话'; status('麦克风已暂停'); }
function listen() {
  stopAudio(); if (!token || paused || Date.now() >= expiresAt) return;
  state = 'listening'; const turn = epoch, r = new Recognition(); recognition = r;
  r.lang = 'zh-CN'; r.continuous = true; r.interimResults = true;
  r.onstart = () => { if (turn === epoch && recognition === r) { noStarts = 0; status('正在听，你可以说话'); } };
  r.onresult = event => {
    if (turn !== epoch || recognition !== r || state !== 'listening') return;
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      if (event.results[i].isFinal) finalText += event.results[i][0].transcript;
      else interim += event.results[i][0].transcript;
    }
    $('interim').textContent = finalText + interim; clearTimeout(finalTimer);
    if (finalText.trim()) finalTimer = setTimeout(() => submit(finalText.trim()), interim ? 1600 : 650);
  };
  r.onerror = event => {
    if (turn !== epoch || recognition !== r) return;
    if (event.error === 'no-speech') return;
    ready(); stopAudio();
    status(event.error === 'not-allowed' || event.error === 'service-not-allowed' ? '麦克风或语音识别未获准。请允许权限后点击“继续说话”。' : '语音识别不可用，请检查网络或换用 Safari / Chrome 后重试。', true);
  };
  r.onend = () => {
    if (turn !== epoch || recognition !== r || paused || state !== 'listening') return;
    if (finalText.trim()) { submit(finalText.trim()); return; }
    if (++noStarts >= 3) { ready(); status('语音识别已暂停，请点击“继续说话”重试。', true); return; }
    restartTimer = setTimeout(() => { if (turn === epoch) listen(); }, 500);
  };
  try { r.start(); } catch { ready(); status('无法启动麦克风，请在系统浏览器打开。', true); }
}
async function submit(text) {
  if (!token || state !== 'listening') return;
  const turn = ++epoch; state = 'thinking'; stopAudio(); status('正在回答…'); add('你', text);
  try {
    const requestId = crypto.randomUUID(); let { request } = await api('turn', { requestId, text });
    while (!['done','failed','canceled','interrupted'].includes(request.status)) {
      await new Promise(resolve => setTimeout(resolve, 300)); if (turn !== epoch) return;
      ({ request } = await api('result?id=' + encodeURIComponent(request.id)));
    }
    if (turn !== epoch) return;
    if (request.status !== 'done') { ready(); status(request.status === 'canceled' ? '回答已停止，点击“继续说话”。' : '这次回答未完成，请点击“继续说话”。', true); return; }
    add($('name').textContent, request.text || '（没有文字回复）');
    if (paused) { ready(); return; }
    speak(request.text, turn);
  } catch (error) { if (turn !== epoch) return; ready(); status(error.message, true); if (error.code === 'CALL_EXPIRED') endLocal(); }
}
function speak(text, turn) {
  state = 'speaking'; status('正在说话');
  const spoken = String(text || '').replace(/```[\s\S]*?```/g, '代码请看通话记录。').replace(/[#*_`]/g, '').slice(0, 6000);
  if (!spoken.trim()) { listen(); return; }
  const parts = spoken.match(/[\s\S]{1,180}(?:[。！？\n]|$)|[\s\S]{1,180}/g) || [spoken];
  const next = () => {
    if (turn !== epoch || paused || !token) return;
    if (!parts.length) { listen(); return; }
    const utterance = new SpeechSynthesisUtterance(parts.shift()); utterance.lang = 'zh-CN';
    const voice = speechSynthesis.getVoices().find(v => /^zh[-_]CN/i.test(v.lang)); if (voice) utterance.voice = voice;
    utterance.onend = next;
    utterance.onerror = () => { if (turn === epoch && state === 'speaking') { ready(); status('语音播放失败，回复已显示。点击“继续说话”重试。', true); } };
    speechSynthesis.speak(utterance);
  }; next();
}
function endLocal() { ++epoch; token = ''; expiresAt = 0; stopAudio(); state = 'ended'; controls(false); $('join').disabled = true; $('timer').textContent = ''; }
$('join').onclick = async () => {
  $('join').disabled = true; status('正在连接…'); speechSynthesis.speak(new SpeechSynthesisUtterance(''));
  try {
    const data = token ? await api('info') : await api('connect', { invite: invitation });
    token = data.token || token; invitation = ''; history.replaceState(null, '', location.pathname);
    expiresAt = data.expiresAt; updateClock(); $('name').textContent = data.botName; controls(true); paused = false; ++epoch;
    $('hint').textContent = '回答时麦克风暂停；点击“打断并说话”可继续说话。'; $('mute').textContent = '暂停麦克风';
    // A reload must cancel an older still-running answer before accepting a new turn.
    if (data.current) await api('stop', {});
    listen();
  } catch (error) { status(error.message, true); $('join').disabled = false; }
};
async function stopAndListen() {
  const turn = ++epoch; stopAudio(); state = 'stopping'; status('正在准备麦克风…');
  try { await api('stop', {}); if (turn !== epoch || !token) return; paused = false; $('mute').textContent = '暂停麦克风'; listen(); }
  catch (e) { if (turn !== epoch) return; ready(); status(e.message, true); }
}
$('mute').onclick = () => { if (paused) { stopAndListen(); } else { paused = true; const turn = ++epoch; stopAudio(); ready(); api('stop', {}).catch(() => { if (turn === epoch) status('停止请求未确认，请检查网络或挂断。', true); }); } };
$('interrupt').onclick = stopAndListen;
$('hangup').onclick = async () => { ++epoch; stopAudio(); try { await api('hangup', {}); status('通话已结束'); } catch { status('本机已停止录音，服务端挂断未确认；通话会在有效期结束后关闭。', true); } finally { endLocal(); } };
window.addEventListener('pagehide', () => { stopAudio(); if (token) fetch('/voice/api/hangup', { method:'POST', headers:{'Content-Type':'application/json',Authorization:'Bearer ' + token}, body:'{}', keepalive:true }).catch(() => {}); });
function updateClock() { if (!expiresAt) return; const left = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)); $('timer').textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2,'0')}`; if (!left) { endLocal(); status('已达到15分钟，通话结束。'); } }
setInterval(updateClock, 1000);
if (!window.isSecureContext || !Recognition || !window.speechSynthesis) { $('join').disabled = true; status('此浏览器不支持语音通话', true); $('hint').textContent = '请在 Safari 或 Chrome 打开完整链接。跨设备使用需要 HTTPS；飞书内置浏览器可能不支持语音识别。'; }
else if (!invitation && !token) { $('join').disabled = true; status('缺少通话链接，请在本机配置页生成。', true); }
else status(token ? '可重新接通' : '点击接通后开始说话');
