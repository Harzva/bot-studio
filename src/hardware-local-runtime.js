'use strict';
// Own the lifecycle of the upstream MLX Audio service; inference stays upstream.
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const MODEL = 'mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit';
const REVISION = '049ef77fe8816b536193c0c25f9a214d17921282';
const DEFAULT_PYTHON = path.join(os.homedir(), '.local/share/openbot-mlx-audio-proof/bin/python');
const MODEL_CACHE = path.join(os.homedir(), '.cache/huggingface/hub');
const DEFAULT_LOG_DIR = path.join(os.homedir(), 'Library/Logs/OpenBot/hardware-tts');
// The upstream service exits if its owning App disappears, including SIGKILL.
// No PID files, process-name search, or termination of unrelated services.
const LAUNCHER = `import os,sys,threading,time,runpy
owner=os.getppid()
def watch_owner():
 while True:
  time.sleep(1)
  if os.getppid()!=owner: os._exit(0)
threading.Thread(target=watch_owner,daemon=True).start()
sys.argv[0]='mlx_audio.server'
runpy.run_module('mlx_audio.server',run_name='__main__')
`;
const failure = code => Object.assign(new Error(code), { code });

function checkLocalPreparation(python = DEFAULT_PYTHON) {
  if (!path.isAbsolute(python) || !/^python(?:3(?:\.\d+)?)?$/.test(path.basename(python))) throw failure('LOCAL_TTS_CONFIG_INVALID');
  try { fs.accessSync(python, fs.constants.X_OK); } catch (_) { throw failure('LOCAL_TTS_RUNTIME_MISSING'); }
  try {
    const modelRoot = path.join(MODEL_CACHE, 'models--' + MODEL.replace('/', '--'));
    if (fs.readFileSync(path.join(modelRoot, 'refs/main'), 'utf8').trim() !== REVISION) throw new Error();
    for (const file of ['model.safetensors', 'speech_tokenizer/model.safetensors']) {
      if (fs.statSync(path.join(modelRoot, 'snapshots', REVISION, file)).size < 100000000) throw new Error();
    }
  } catch (_) { throw failure('LOCAL_TTS_MODEL_MISSING'); }
  return { provider: 'mlx-local', model: MODEL, revision: REVISION, prepared: true };
}

function freePort(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(failure('LOCAL_TTS_PORT_BUSY')));
    server.listen(port, '127.0.0.1', () => server.close(resolve));
  });
}
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(failure('ABORT_ERR')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

class HardwareLocalRuntime extends EventEmitter {
  constructor({ python = DEFAULT_PYTHON, port = 18794, voice = 'Vivian', logDir = DEFAULT_LOG_DIR } = {}) {
    super();
    if (!path.isAbsolute(python) || !/^python(?:3(?:\.\d+)?)?$/.test(path.basename(python)) ||
        !Number.isInteger(port) || port < 1024 || port > 65535 || !['Vivian', 'Ryan'].includes(voice) ||
        typeof logDir !== 'string' || !logDir || !path.isAbsolute(logDir) || /[\x00-\x1f\x7f]/.test(logDir)) {
      throw failure('LOCAL_TTS_CONFIG_INVALID');
    }
    this.python = python; this.port = port; this.voice = voice; this.logDir = logDir;
    this.phase = 'stopped'; this.error = null; this.closed = false; this.child = null;
    this.controller = new AbortController();
  }
  snapshot() { return { provider: 'mlx-local', phase: this.phase, error: this.error, voice: this.voice }; }
  change(phase, error = null) { this.phase = phase; this.error = error; this.emit('changed', this.snapshot()); }
  start() {
    if (this.starting) return this.starting;
    this.starting = this.launch(); this.starting.catch(() => {});
    return this.starting;
  }
  check() {
    if (this.closed || this.controller.signal.aborted) throw failure('ABORT_ERR');
    if (this.child && this.child.exitCode !== null) throw failure('LOCAL_TTS_PROCESS_EXITED');
  }
  prepareLogDirectory() {
    // Upstream creates only its final log directory, so a fresh HOME needs the
    // parent chain first. Existing directories and their permissions stay intact.
    try { fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 }); }
    catch (_) { throw failure('LOCAL_TTS_LOG_DIR_UNAVAILABLE'); }
  }
  async launch() {
    this.change('starting');
    try {
      this.check();
      checkLocalPreparation(this.python);
      await freePort(this.port); this.check();
      this.prepareLogDirectory();
      this.child = spawn(this.python, ['-c', LAUNCHER, '--host', '127.0.0.1', '--port', String(this.port),
        '--allowed-origins', 'app://openbot', '--log-dir', this.logDir], {
        cwd: os.homedir(), stdio: 'ignore', windowsHide: true,
        env: { ...process.env, HF_HUB_CACHE: MODEL_CACHE, HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', PYTHONUNBUFFERED: '1' }
      });
      this.child.on('error', () => { if (!this.closed) { this.change('error', 'LOCAL_TTS_PROCESS_FAILED'); this.controller.abort(); } });
      this.child.on('exit', () => {
        if (!this.closed) { this.change('error', 'LOCAL_TTS_PROCESS_EXITED'); this.controller.abort(); }
      });
      const deadline = Date.now() + 120000;
      let ready = false;
      while (Date.now() < deadline) {
        this.check();
        try {
          const response = await fetch(`http://127.0.0.1:${this.port}/v1/models`, {
            signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(1500)]), redirect: 'error'
          });
          ready = response.ok; await response.body?.cancel();
        } catch (_) { this.check(); }
        if (ready) break;
        await delay(200, this.controller.signal);
      }
      if (!ready) throw failure('LOCAL_TTS_START_TIMEOUT');
      this.change('warming');
      // Decode a short utterance to initialize GPU kernels, but never play it.
      const response = await fetch(`http://127.0.0.1:${this.port}/v1/audio/speech`, {
        method: 'POST', redirect: 'error',
        signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(120000)]),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, input: '嗯，我在。', voice: this.voice, lang_code: 'Chinese',
          response_format: 'pcm', stream: true, streaming_interval: 0.32, max_tokens: 80 })
      });
      if (!response.ok || !/^audio\/pcm(?:;|$)/i.test(response.headers.get('content-type') || '')) {
        await response.body?.cancel(); throw failure('LOCAL_TTS_WARMUP_FAILED');
      }
      const reader = response.body.getReader(); let bytes = 0;
      try {
        while (true) {
          this.check(); const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 24000 * 2 * 15) throw failure('LOCAL_TTS_WARMUP_LIMIT');
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      this.check();
      if (!bytes || bytes % 2) throw failure('LOCAL_TTS_WARMUP_FAILED');
      this.change('ready'); return this.snapshot();
    } catch (error) {
      if (!this.closed) {
        this.change('error', this.error || (/^LOCAL_TTS_/.test(error.code || '') ? error.code : 'LOCAL_TTS_START_FAILED'));
        this.controller.abort();
        await this.stopChild();
      }
      throw failure(this.closed ? 'ABORT_ERR' : this.error);
    }
  }
  async stopChild() {
    const child = this.child;
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); }, 5000);
      const finish = () => { clearTimeout(timer); resolve(); };
      child.once('exit', finish); child.once('error', finish);
      // Only this instance's child is terminated; a busy foreign port is rejected.
      child.kill('SIGTERM');
    });
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true; this.controller.abort();
    this.closing = (async () => { await this.stopChild(); this.change('stopped'); })();
    return this.closing;
  }
}
module.exports = { HardwareLocalRuntime, DEFAULT_PYTHON, checkLocalPreparation };
