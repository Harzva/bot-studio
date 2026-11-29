# Executed only after the desktop displays and consumes a reviewed deployment plan.
import os, sys, json, pathlib, hashlib, tarfile, subprocess, time, signal, shutil, pwd, grp, socket, re, tempfile

ROOT = pathlib.Path('/')
RESERVED = ['/opt/openbot', '/etc/openbot', '/var/lib/openbot', '/var/lib/openbot-desktops',
            '/var/lib/openbot-workspace', '/run/openbot-desktops',
            '/etc/systemd/system/openbot-node.service', '/etc/systemd/system/openbot-desktops.service']
APT_PLAN_RECORDER = "#!/usr/bin/python3\nimport json,os,sys,re\nargs=sys.argv[1:]\nif args[:3]!=['install','-s','--no-install-recommends'] or not 3<len(args)<=515 or not all(re.fullmatch(r'[a-z0-9][a-z0-9+.-]*(?::[a-z0-9]+)?',item) for item in args[3:]): sys.exit(64)\nwith open(os.environ['OPENBOT_APT_PLAN'],'x') as f:\n os.chmod(f.fileno(),0o600); json.dump(args,f)\n"

class DeploymentInterrupted(Exception): pass
def interrupted(_signal, _frame):
    raise DeploymentInterrupted('部署连接已中断；已写入内容保留，请核查服务器')
def at(value): return ROOT / value.lstrip('/')
def emit(**value): print(json.dumps(value), flush=True)
def require(ok, message):
    if not ok: raise RuntimeError(message)
def private_json(file, value, owner=None):
    tmp = file.with_name(file.name+'.next')
    with tmp.open('x') as f:
        os.chmod(tmp, 0o600); json.dump(value,f,ensure_ascii=False); f.flush(); os.fsync(f.fileno())
    if owner: os.chown(tmp,*owner)
    tmp.replace(file)
def public_tree(directory, check=lambda:None):
    # Only call for newly owned, credential-free source/dependency/browser trees.
    # npm inherits the SSH caller's umask too; root ownership must not hide its
    # files from the non-root services. Never follow package-created symlinks.
    directory.chmod(0o755)
    for parent, directories, files in os.walk(directory, followlinks=False):
        check()
        for name in directories:
            item=pathlib.Path(parent)/name
            if not item.is_symlink(): item.chmod(0o755)
        for name in files:
            item=pathlib.Path(parent)/name
            if not item.is_symlink() and item.is_file():
                item.chmod(0o755 if item.stat().st_mode&0o111 else 0o644)

def os_release():
    return dict((key, value.strip('"')) for key,value in
                (line.split('=',1) for line in at('/etc/os-release').read_text().splitlines() if '=' in line))
def supported_os(values):
    try: version = tuple(map(int,values.get('VERSION_ID','').split('.')[:2]))
    except ValueError: return False
    return (values.get('ID')=='debian' and version >= (12,)) or (values.get('ID')=='ubuntu' and version >= (22,4))
def node_version(binary):
    raw=subprocess.check_output([binary,'--version'],text=True,timeout=12).strip()
    require(re.fullmatch(r'v\d+\.\d+\.\d+',raw) is not None,'Node.js 版本无效')
    return tuple(map(int,raw[1:].split('.')))
def apt_plan_packages(value):
    require(isinstance(value,list) and value[:3]==['install','-s','--no-install-recommends'] and
            3<len(value)<=515 and all(isinstance(item,str) and re.fullmatch(r'[a-z0-9][a-z0-9+.-]*(?::[a-z0-9]+)?',item) for item in value[3:]),
            '浏览器依赖 dry-run 命令结构无效，请人工核查')
    return value[3:]

def validate_apt_simulation(output):
    # APT's simulation operation records are stable with LC_ALL=C. Bracketed
    # old versions identify already-installed packages, including reinstalls.
    require(not any(re.match(r'^(?:Remv|Purg)\s',line) or re.match(r'^Inst\s+\S+\s+\[',line)
                    for line in (item.lstrip() for item in output.splitlines())),
            '依赖安装计划会升级或移除已有软件包；已停止，请人工核查私有部署日志')

def bot_ids(bots):
    rows=bots.get('bots') if isinstance(bots,dict) else None
    require(isinstance(rows,list) and rows,'需要至少一个 Bot')
    ids=[row.get('id') if isinstance(row,dict) else None for row in rows]
    require(all(isinstance(x,str) and re.fullmatch(r'[a-zA-Z0-9_-]{1,80}',x) for x in ids) and len(set(ids))==len(ids),'Bot 桌面身份无效或重复')
    return ids

def install(request):
    job_id = request['jobId']
    require(isinstance(job_id,str) and re.fullmatch(r'[0-9a-f]{32}',job_id),'部署编号无效')
    require(os.geteuid()==0,'需要 root 或免密 sudo 权限')
    require(hashlib.sha256(at('/etc/machine-id').read_bytes()).hexdigest()==request['hostId'],'服务器身份变化，请重新检查')
    require(not any(at(p).exists() or at(p).is_symlink() for p in RESERVED),'服务器已有 Bot Studio 或未完成安装，请连接已有节点并人工核查')
    values=os_release(); require(supported_os(values),'需要 Debian 12+ 或 Ubuntu 22.04+')
    node=shutil.which('node'); npm=shutil.which('npm')
    require(node and npm and node_version(node)>=(24,9,0),'请先通过受信任的软件源安装 Node.js 24.9.0+ 与 npm')
    require(shutil.which('apt-get') and shutil.which('runuser'),'需要 apt-get 与 runuser')
    ids=bot_ids(request['bots'])
    for name in ['openbot']:
        try: pwd.getpwnam(name); raise RuntimeError('已有 openbot 用户，请人工核查')
        except KeyError: pass
    try: grp.getgrnam('openbot'); raise RuntimeError('已有 openbot 用户组，请人工核查')
    except KeyError: pass
    for lookup in [pwd.getpwuid,grp.getgrgid]:
        try: lookup(10001); raise RuntimeError('UID/GID 10001 已被占用')
        except KeyError: pass
    probe=socket.socket()
    try: probe.bind(('127.0.0.1',4718))
    finally: probe.close()
    base=at('/var/lib/openbot-deploy'); base.mkdir(mode=0o700,parents=True,exist_ok=True)
    require(not base.is_symlink() and base.is_dir() and base.stat().st_uid==os.getuid() and base.stat().st_mode&0o022==0,'部署目录无效')
    cancelled=base/(job_id+'.cancel'); journal=base/(job_id+'.json')
    def check(): require(not cancelled.exists(),'部署已取消；已写入内容保留，请重新检查服务器')
    def step(phase):
        check(); private_json(journal,{'version':1,'jobId':job_id,'phase':phase,'status':'running'})
        emit(event='progress',phase=phase)
    def run(args, cwd=None, timeout=1200, capture=False):
        check(); log=base/(job_id+'.log')
        captured=tempfile.TemporaryFile(dir=base) if capture else None
        output=''
        try:
            with log.open('ab') as stream:
                os.chmod(log,0o600)
                p=subprocess.Popen(args,cwd=cwd,stdout=captured if capture else stream,stderr=stream,start_new_session=True)
                started=time.monotonic()
                try:
                    while p.poll() is None:
                        check(); require(time.monotonic()-started<timeout,'部署命令超时，请核查服务器的私有部署日志')
                        time.sleep(.2)
                    require(p.returncode==0,'部署命令未完成，详情仅保存于服务器的私有部署日志')
                finally:
                    if p.poll() is None:
                        try: os.killpg(p.pid,signal.SIGTERM)
                        except ProcessLookupError: pass
                        try: p.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            try: os.killpg(p.pid,signal.SIGKILL)
                            except ProcessLookupError: pass
                            p.wait()
                    if captured:
                        captured.seek(0); data=captured.read(); stream.write(data)
                        output=data.decode('utf-8',errors='replace')
        finally:
            if captured: captured.close()
        check()
        return output
    def apt_install(packages):
        prefix=['env','LC_ALL=C','DEBIAN_FRONTEND=noninteractive','NEEDRESTART_MODE=l','apt-get']
        arguments=['install','-y','--no-install-recommends','--no-upgrade','--no-remove',*packages]
        plan=run([*prefix,'--simulate',*arguments],capture=True)
        validate_apt_simulation(plan)
        # This is a bounded preflight, not an atomic lock on external APT jobs.
        run([*prefix,*arguments])
    def browser_dependencies(node,cli,release):
        # Playwright 1.62.1 dry-run invokes apt-get install -s, but only prints
        # a missing-package summary. Record its argv without executing it, then
        # apply the same safe simulation/install path as our own dependencies.
        directory=base/(job_id+'.apt-plan-bin'); directory.mkdir(mode=0o700)
        record=base/(job_id+'.apt-args.json')
        recorder=directory/'apt-get'
        recorder.write_text(APT_PLAN_RECORDER.replace('#!/usr/bin/python3', '#!'+sys.executable,1))
        recorder.chmod(0o700)
        with (base/(job_id+'.log')).open('ab') as log:
            os.chmod(log.fileno(),0o600)
            log.write(b'[OpenBot] Recording Playwright dry-run argv only; its package-status summary is synthetic.\n')
        run(['env','LC_ALL=C','PATH='+str(directory)+':/usr/bin:/bin','OPENBOT_APT_PLAN='+str(record),node,cli,'install-deps','--dry-run','chromium'],cwd=release)
        require(record.is_file() and not record.is_symlink() and record.stat().st_size<=65536,'浏览器依赖 dry-run 没有提供可识别的计划')
        apt_install(apt_plan_packages(json.loads(record.read_text())))
    try:
        archive=at('/var/tmp')/('openbot-'+job_id+'.tgz')
        require(hashlib.sha256(archive.read_bytes()).hexdigest()==request['archiveSha256'],'上传源码校验失败')
        release_id=request['release']
        require(isinstance(release_id,str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}',release_id),'版本目录无效')
        release=at('/opt/openbot/releases')/release_id
        require(not release.exists(),'同版本部署目录已存在，请人工核查')
        step('verify'); release.mkdir(parents=True,mode=0o755)
        # mkdir modes alone are reduced by a caller umask such as 077.
        for directory in [at('/opt/openbot'),at('/opt/openbot/releases'),release]: directory.chmod(0o755)
        expected=request['files']
        with tarfile.open(archive) as t:
            all_members=t.getmembers(); members=[m for m in all_members if m.isfile()]
            require(all(m.isfile() or m.isdir() for m in all_members),'源码包含非法类型')
            require(all(not m.name.startswith('/') and '..' not in pathlib.PurePosixPath(m.name).parts for m in all_members),'源码包含非法路径')
            names=[m.name.removeprefix('./') for m in members]
            require(len(names)==len(set(names)) and set(names)==set(expected),'源码文件清单不匹配')
            for m,name in zip(members,names):
                check()
                data=t.extractfile(m).read()
                require(hashlib.sha256(data).hexdigest()==expected[name],'源码文件校验失败')
                target=release/name; target.parent.mkdir(mode=0o755,parents=True,exist_ok=True); target.write_bytes(data)
        require(json.loads((release/'package.json').read_text()).get('dependencies',{}).get('playwright-core')=='1.62.1','浏览器依赖必须固定为 playwright-core 1.62.1')
        public_tree(release,check)
        (release/'deploy/node/run-native.sh').chmod(0o755)
        # Keep the existing progress protocol: "image" now prepares shared host dependencies.
        step('image')
        run(['apt-get','update'])
        packages=['xvfb','xauth','x11-utils','xdotool','xclip','scrot','dbus-x11','xfwm4','thunar','mousepad','fonts-dejavu-core','fonts-noto-cjk','util-linux','ca-certificates']
        if values['ID']=='debian': packages.extend(['chromium','chromium-sandbox'])
        apt_install(packages)
        run(['groupadd','--gid','10001','openbot'])
        run(['useradd','--uid','10001','--gid','10001','--home-dir','/var/lib/openbot','--no-create-home','--shell','/usr/sbin/nologin','openbot'])
        home=at('/var/lib/openbot'); home.mkdir(mode=0o700); os.chown(home,10001,10001)
        desktops=at('/var/lib/openbot-desktops'); desktops.mkdir(mode=0o700); os.chown(desktops,10001,10001)
        workspace=at('/var/lib/openbot-workspace'); workspace.mkdir(mode=0o700); os.chown(workspace,10001,10001)
        run(['chown','-R','10001:10001',str(release)])
        # Never run npm lifecycle scripts as root (or during this install).
        user_env=['runuser','--user','openbot','--','env','HOME='+str(home),
                  'PATH='+os.path.dirname(node)+':'+os.path.dirname(npm)+':/usr/local/bin:/usr/bin:/bin',
                  'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1']
        run([*user_env,npm,'ci','--omit=dev','--ignore-scripts','--engine-strict','--no-audit','--no-fund'],cwd=release)
        require(json.loads((release/'node_modules/playwright-core/package.json').read_text()).get('version')=='1.62.1','已安装的浏览器依赖版本不符')
        cli=str(release/'node_modules/playwright-core/cli.js')
        browsers=at('/opt/openbot/browsers')
        if values['ID']=='ubuntu':
            browsers.mkdir(mode=0o755); browsers.chmod(0o755); os.chown(browsers,10001,10001)
            run([*user_env,'PLAYWRIGHT_BROWSERS_PATH='+str(browsers),node,cli,'install','--no-shell','chromium'],cwd=release)
        # Lock the installed source/dependencies before running the pinned dependency installer as root.
        run(['chown','-R','0:0',str(release)]); public_tree(release,check)
        if values['ID']=='ubuntu':
            run(['chown','-R','0:0',str(browsers)]); public_tree(browsers,check)
            browser_dependencies(node,cli,release)
            code="process.stdout.write(require('playwright-core').chromium.executablePath())"
            browser=subprocess.check_output([*user_env,'PLAYWRIGHT_BROWSERS_PATH='+str(browsers),node,'-e',code],cwd=release,text=True,timeout=15).strip()
            require(pathlib.Path(browser).is_relative_to(browsers),'浏览器路径超出已验证的安装目录')
        else: browser='/usr/bin/chromium'
        require(pathlib.Path(browser).is_absolute() and at(browser).is_file() and os.access(at(browser),os.X_OK),'浏览器未就绪')
        # A real non-root browser launch must succeed with its sandbox enabled.
        run([*user_env,browser,'--headless','--disable-gpu','--dump-dom','about:blank'],timeout=45)
        browser_version=subprocess.check_output([*user_env,browser,'--version'],text=True,timeout=15).strip()
        package_versions=subprocess.check_output(['dpkg-query','-W','-f=${Package}\t${Version}\t${Architecture}\n'],text=True,timeout=20)
        private_json(base/(job_id+'.runtime.json'),{'version':1,'mode':'shared-host','release':release_id,'nodeVersion':list(node_version(node)),'playwrightCore':'1.62.1','browser':browser,'browserVersion':browser_version,'sandboxProbe':True})
        package_file=base/(job_id+'.packages.tsv'); package_file.write_text(package_versions); package_file.chmod(0o600)
        step('configure')
        private_json(home/'bots.json',request['bots'],(10001,10001))
        private_json(home/'config.json',request['config'],(10001,10001))
        private_json(home/'node.json',{'version':1,'name':'Bot Studio '+os.uname().nodename},(10001,10001))
        envdir=at('/etc/openbot'); envdir.mkdir(mode=0o750); envdir.chmod(0o750); os.chown(envdir,0,10001)
        private_json(envdir/'desktop.json',{'version':1,'acceptanceVersion':'linux-desktop-v1','runtimes':{bot:{'socketPath':'/run/openbot-desktops/'+hashlib.sha256(bot.encode('utf-8')).hexdigest()[:32]+'.sock'} for bot in ids}},(10001,10001))
        env=envdir/'node.env'
        env.write_text('OPENBOT_NODE_EXECUTABLE='+node+'\nOPENBOT_DATA_DIR=/var/lib/openbot\nOPENBOT_BROWSER_EXECUTABLE='+browser+'\nOPENBOT_DESKTOP_CONFIG=/etc/openbot/desktop.json\nOPENBOT_DESKTOP_HOME=/var/lib/openbot-desktops\nOPENBOT_DESKTOP_WORKSPACE=/var/lib/openbot-workspace\nOPENBOT_DESKTOP_CHROMIUM='+browser+'\n')
        env.chmod(0o600)
        link=at('/opt/openbot/.current-next'); link.symlink_to(release); link.replace(at('/opt/openbot/current'))
        shutil.copyfile(release/'deploy/node/openbot-node-native.service',at('/etc/systemd/system/openbot-node.service'))
        shutil.copyfile(release/'deploy/desktop/openbot-desktops.service',at('/etc/systemd/system/openbot-desktops.service'))
        step('service'); run(['systemctl','daemon-reload']); run(['systemctl','enable','--now','openbot-desktops.service','openbot-node.service'])
        from urllib.request import urlopen
        ready=False
        for _ in range(90):
            check()
            try:
                with urlopen('http://127.0.0.1:4718/api/v1/ping',timeout=2) as r: ready=json.load(r).get('ok') is True
                if ready: break
            except Exception: pass
            time.sleep(1)
        require(ready,'节点尚未就绪；安装资料保留，请检查 openbot-node.service 与 openbot-desktops.service')
        token=json.loads((home/'node.json').read_text())['token']
        require(isinstance(token,str) and len(token)>=24,'节点令牌尚未生成')
        private_json(journal,{'version':1,'jobId':job_id,'status':'done','phase':'ready','release':release_id,'mode':'shared-host','browser':browser,'sandboxProbe':True})
        emit(ok=True,token=token,release=release_id)
    except Exception as error:
        private_json(journal,{'version':1,'jobId':job_id,'status':'interrupted' if cancelled.exists() or isinstance(error,DeploymentInterrupted) else 'failed','message':str(error)})
        raise

if __name__=='__main__':
    signal.signal(signal.SIGTERM,interrupted)
    signal.signal(signal.SIGHUP,interrupted)
    try: install(json.load(sys.stdin))
    except Exception as error:
        emit(ok=False,message=str(error)); sys.exit(1)
