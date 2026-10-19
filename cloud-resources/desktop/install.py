# Executed only after the desktop displays and consumes a reviewed deployment plan.
import os, sys, json, pathlib, hashlib, tarfile, subprocess, time, signal, shutil, pwd, grp, socket, re

ROOT = pathlib.Path('/')
class DeploymentInterrupted(Exception): pass
def interrupted(_signal, _frame):
    raise DeploymentInterrupted('部署连接已中断；已写入内容保留，请核查服务器')
def at(value): return ROOT / value.lstrip('/')
def emit(**value):
    print(json.dumps(value), flush=True)
def require(ok, message):
    if not ok: raise RuntimeError(message)
def private_json(file, value, owner=None):
    tmp = file.with_name(file.name+'.next')
    with tmp.open('x') as f:
        os.chmod(tmp, 0o600); json.dump(value,f,ensure_ascii=False); f.flush(); os.fsync(f.fileno())
    if owner: os.chown(tmp,*owner)
    tmp.replace(file)

def command_network_exists():
    return subprocess.run(['docker','network','inspect','openbot-node'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0

def install(request):
    job_id = request['jobId']
    require(len(job_id)==32 and all(c in '0123456789abcdef' for c in job_id),'部署编号无效')
    require(os.geteuid()==0,'需要 root 或免密 sudo 权限')
    require(hashlib.sha256(at('/etc/machine-id').read_bytes()).hexdigest()==request['hostId'],'服务器身份变化，请重新检查')
    reserved = ['/opt/openbot','/etc/openbot','/var/lib/openbot','/etc/systemd/system/openbot-node.service']
    require(not any(at(p).exists() or at(p).is_symlink() for p in reserved),'服务器已有 OpenBot 或未完成安装，请连接已有节点并人工核查')
    require(not command_network_exists(),'已有同名 Docker 网络，请人工核查')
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
    def run(args, cwd=None):
        check()
        log=base/(job_id+'.log')
        with log.open('ab') as stream:
            os.chmod(log,0o600)
            p=subprocess.Popen(args,cwd=cwd,stdout=stream,stderr=stream,start_new_session=True)
            try:
                while p.poll() is None:
                    check()
                    time.sleep(.2)
                require(p.returncode==0,'部署命令未完成，详情仅保存于服务器的私有部署日志')
            finally:
                if p.poll() is None:
                    os.killpg(p.pid,signal.SIGTERM)
                    try: p.wait(timeout=5)
                    except subprocess.TimeoutExpired: os.killpg(p.pid,signal.SIGKILL); p.wait()
        check()
    try:
        archive=at('/var/tmp')/('openbot-'+job_id+'.tgz')
        require(hashlib.sha256(archive.read_bytes()).hexdigest()==request['archiveSha256'],'上传源码校验失败')
        release_id=request['release']
        require(all(c.isalnum() or c in '.-' for c in release_id) and not release_id.startswith('.'),'版本目录无效')
        release=at('/opt/openbot/releases')/release_id
        require(not release.exists(),'同版本部署目录已存在，请人工核查')
        step('verify'); release.mkdir(parents=True,mode=0o755)
        expected=request['files']
        with tarfile.open(archive) as t:
            members=[m for m in t.getmembers() if m.isfile()]
            require(all(m.isfile() or m.isdir() for m in t.getmembers()),'源码包含非法类型')
            require(all(not m.name.startswith('/') and '..' not in pathlib.PurePosixPath(m.name).parts for m in t.getmembers()),'源码包含非法路径')
            require({m.name.removeprefix('./') for m in members}==set(expected),'源码文件清单不匹配')
            for m in members:
                name=m.name.removeprefix('./'); data=t.extractfile(m).read()
                require(hashlib.sha256(data).hexdigest()==expected[name],'源码文件校验失败')
                target=release/name; target.parent.mkdir(mode=0o755,parents=True,exist_ok=True); target.write_bytes(data)
        for name in ['entrypoint.sh','run-container.sh']: (release/'deploy/node'/name).chmod(0o755)
        step('image')
        image_tag='openbot-node:'+release_id
        run(['docker','build','-f','deploy/node/Dockerfile','-t',image_tag,'.'],cwd=release)
        image=subprocess.check_output(['docker','image','inspect',image_tag,'--format','{{.Id}}'],text=True).strip()
        require(image.startswith('sha256:') and len(image)==71,'镜像校验失败')
        browser_code="const fs=require('fs'),p=require('playwright-core').chromium.executablePath();if(!fs.existsSync(p))process.exit(1);process.stdout.write(p)"
        browser=subprocess.check_output(['docker','run','--rm','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--entrypoint','node',image,'-e',browser_code],text=True).strip()
        require(re.fullmatch(r'/ms-playwright/chromium-[0-9]+/chrome-linux(?:64)?/chrome',browser),'固定镜像的浏览器路径无效')
        step('configure')
        run(['groupadd','--gid','10001','openbot'])
        run(['useradd','--uid','10001','--gid','10001','--home-dir','/var/lib/openbot','--no-create-home','--shell','/usr/sbin/nologin','openbot'])
        home=at('/var/lib/openbot'); home.mkdir(mode=0o700); os.chown(home,10001,10001)
        private_json(home/'bots.json',request['bots'],(10001,10001))
        private_json(home/'config.json',request['config'],(10001,10001))
        private_json(home/'node.json',{'version':1,'name':'OpenBot '+os.uname().nodename},(10001,10001))
        envdir=at('/etc/openbot'); envdir.mkdir(mode=0o700)
        env=envdir/'node.env'; env.write_text('OPENBOT_IMAGE='+image+'\nOPENBOT_DATA_DIR=/var/lib/openbot\nOPENBOT_BROWSER_EXECUTABLE='+browser+'\n'); env.chmod(0o600)
        run(['docker','network','create','--driver','bridge','--opt','com.docker.network.bridge.enable_icc=false','openbot-node'])
        link=at('/opt/openbot/.current-next'); link.symlink_to(release); link.replace(at('/opt/openbot/current'))
        shutil.copyfile(release/'deploy/node/openbot-node.service',at('/etc/systemd/system/openbot-node.service'))
        step('service'); run(['systemctl','daemon-reload']); run(['systemctl','enable','--now','openbot-node.service'])
        from urllib.request import urlopen
        ready=False
        for _ in range(90):
            check()
            try:
                with urlopen('http://127.0.0.1:4718/api/v1/ping',timeout=2) as r: ready=json.load(r).get('ok') is True
                if ready: break
            except Exception: pass
            time.sleep(1)
        require(ready,'节点尚未就绪；安装资料保留，请检查 openbot-node.service')
        token=json.loads((home/'node.json').read_text())['token']
        require(isinstance(token,str) and len(token)>=24,'节点令牌尚未生成')
        private_json(journal,{'version':1,'jobId':job_id,'status':'done','phase':'ready','release':release_id,'image':image})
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
