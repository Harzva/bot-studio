import os, json, pathlib, subprocess, shutil, hashlib, re

def command(args):
    try: return subprocess.run(args,capture_output=True,text=True,timeout=12).returncode==0
    except Exception: return False

def version_of_node():
    try:
        text=subprocess.check_output(['node','--version'],text=True,timeout=12).strip()
        return tuple(map(int,text[1:].split('.'))) if re.fullmatch(r'v\d+\.\d+\.\d+',text) else ()
    except Exception: return ()

def memory_facts(text):
    values={}
    for line in text.splitlines():
        match=re.fullmatch(r'(MemTotal|MemAvailable):\s+(\d+)\s+kB\s*',line)
        if match: values[match[1]]=int(match[2])
    return {
        'memoryGiB':round(values['MemTotal']/1024**2,1) if 'MemTotal' in values else None,
        'availableMemoryMiB':values['MemAvailable']//1024 if 'MemAvailable' in values else None
    }

def inspect():
    facts={}
    try:
        values=dict(line.split('=',1) for line in pathlib.Path('/etc/os-release').read_text().splitlines() if '=' in line)
        facts['os']=values.get('ID','').strip('"'); facts['osVersion']=values.get('VERSION_ID','').strip('"')
        facts['hostId']=hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest()
        facts['hostname']=os.uname().nodename; facts['architecture']=os.uname().machine
        facts['root']=os.geteuid()==0; facts['sudo']=facts['root'] or command(['sudo','-n','true'])
        facts['systemd']=pathlib.Path('/run/systemd/system').exists()
        node_version=version_of_node(); facts['nodeVersion']='.'.join(map(str,node_version))
        facts['npm']=bool(shutil.which('npm')) and command(['npm','--version'])
        facts['nativeTools']=all(shutil.which(name) for name in ['apt-get','runuser','flock'])
        facts['deploymentMode']='shared-host'
        # Native systemd services use PID 1's network. SSH forwarding and the
        # installer's localhost health probe must address that same loopback.
        try:
            current_network=os.readlink('/proc/self/ns/net')
            service_network=os.readlink('/proc/1/ns/net')
            facts['sameNetworkNamespace']=bool(re.fullmatch(r'net:\[\d+\]',current_network)) and current_network==service_network
        except OSError: facts['sameNetworkNamespace']=False
        facts.update(memory_facts(pathlib.Path('/proc/meminfo').read_text()))
        facts['freeDiskGiB']=round(shutil.disk_usage('/var/lib').free/1024**3,1)
        facts['existingNode']=any(pathlib.Path(p).exists() or pathlib.Path(p).is_symlink() for p in ['/opt/openbot','/etc/openbot','/var/lib/openbot','/var/lib/openbot-desktops','/var/lib/openbot-workspace','/run/openbot-desktops','/etc/systemd/system/openbot-node.service','/etc/systemd/system/openbot-desktops.service'])
        try: version=tuple(map(int,facts['osVersion'].split('.')[:2]))
        except ValueError: version=()
        supported=(facts['os']=='debian' and version>=(12,)) or (facts['os']=='ubuntu' and version>=(22,4))
        checks=[
          {'name':'Debian 12+ 或 Ubuntu 22.04+','ok':supported},
          {'name':'x86_64 或 ARM64 处理器','ok':facts['architecture'] in ['x86_64','aarch64']},
          {'name':'systemd 服务管理','ok':facts['systemd']},
          {'name':'管理员权限（root 或免密 sudo）','ok':facts['sudo']},
          {'name':'已安装 Node.js 24.9.0+ 与 npm','ok':node_version>=(24,9,0) and facts['npm']},
          {'name':'原生安装工具（apt-get、runuser、flock）','ok':facts['nativeTools']},
          {'name':'SSH 与主机服务网络一致','ok':facts['sameNetworkNamespace']},
          {'name':'至少 512 MiB 当前可用内存','ok':facts['availableMemoryMiB'] is not None and facts['availableMemoryMiB']>=512},
          {'name':'至少 10 GiB 可用磁盘','ok':facts['freeDiskGiB']>=10},
          {'name':'没有已有或未完成的 Bot Studio 安装','ok':not facts['existingNode']}
        ]
        return {'ok':True,'ready':all(c['ok'] for c in checks),'facts':facts,'checks':checks}
    except Exception:
        return {'ok':False,'message':'无法检查远端环境；需要 Debian 12+ 或 Ubuntu 22.04+、Python 3 与可用的 SSH 认证。'}

if __name__=='__main__': print(json.dumps(inspect()))
