import os, json, pathlib, subprocess, shutil, hashlib

def command(args):
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=12)
        return r.returncode == 0
    except Exception:
        return False

def host_id():
    return hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest()

facts = {}
try:
    values = dict(line.split('=',1) for line in pathlib.Path('/etc/os-release').read_text().splitlines() if '=' in line)
    facts['os'] = values.get('ID','').strip('"')
    facts['osVersion'] = values.get('VERSION_ID','').strip('"')
    facts['hostId'] = host_id()
    facts['hostname'] = os.uname().nodename
    facts['architecture'] = os.uname().machine
    facts['root'] = os.geteuid() == 0
    facts['sudo'] = facts['root'] or command(['sudo','-n','true'])
    facts['docker'] = bool(shutil.which('docker')) and command(([] if facts['root'] else ['sudo','-n']) + ['docker','info'])
    facts['systemd'] = pathlib.Path('/run/systemd/system').exists()
    facts['memoryGiB'] = round(int(pathlib.Path('/proc/meminfo').read_text().split('MemTotal:')[1].split()[0]) / 1024**2,1)
    facts['freeDiskGiB'] = round(shutil.disk_usage('/var/lib').free / 1024**3,1)
    facts['existingNode'] = any(pathlib.Path(p).exists() or pathlib.Path(p).is_symlink() for p in ['/opt/openbot','/etc/openbot','/var/lib/openbot','/etc/systemd/system/openbot-node.service'])
    checks = [
      {'name':'Ubuntu 22.04 或更新版本','ok':facts['os']=='ubuntu' and tuple(map(int,facts['osVersion'].split('.')[:2])) >= (22,4)},
      {'name':'x86_64 或 ARM64 处理器','ok':facts['architecture'] in ['x86_64','aarch64']},
      {'name':'systemd 服务管理','ok':facts['systemd']},
      {'name':'管理员权限（root 或免密 sudo）','ok':facts['sudo']},
      {'name':'已安装且可用的 Docker','ok':facts['docker']},
      {'name':'至少 5 GiB 内存','ok':facts['memoryGiB']>=5},
      {'name':'至少 10 GiB 可用磁盘','ok':facts['freeDiskGiB']>=10},
      {'name':'没有已有或未完成的 OpenBot 安装','ok':not facts['existingNode']}
    ]
    print(json.dumps({'ok':True,'ready':all(c['ok'] for c in checks),'facts':facts,'checks':checks}))
except Exception:
    print(json.dumps({'ok':False,'message':'无法检查远端环境；需要 Ubuntu、Python 3 与可用的 SSH 认证。'}))
