import os, sys, subprocess, unittest, tempfile, pathlib, json, hashlib, tarfile, io, runpy, types, contextlib
from unittest.mock import patch

SCRIPT=pathlib.Path(__file__).resolve().parents[1]/'deploy/desktop/install.py'

class InstallerTests(unittest.TestCase):
    def fixture(self):
        temp=tempfile.TemporaryDirectory(prefix='openbot-installer-owned-'); root=pathlib.Path(temp.name)
        for p in ['etc/systemd/system','var/tmp','var/lib','opt']: (root/p).mkdir(parents=True,exist_ok=True)
        (root/'etc/machine-id').write_text('owned-machine')
        (root/'etc/os-release').write_text('ID=debian\nVERSION_ID=12\n')
        (root/'usr/bin').mkdir(parents=True)
        (root/'usr/bin/chromium').write_text('#!/bin/sh\n'); (root/'usr/bin/chromium').chmod(0o755)
        paths={'deploy/node/run-native.sh':b'#!/bin/sh\n','deploy/node/openbot-node-native.service':b'[Unit]\n','deploy/desktop/openbot-desktops.service':b'[Unit]\n','package.json':b'{"version":"1.0.0","dependencies":{"playwright-core":"1.62.1"}}\n'}
        job='a'*32; archive=root/'var/tmp'/('openbot-'+job+'.tgz')
        with tarfile.open(archive,'w:gz') as t:
            for name,data in paths.items():
                item=tarfile.TarInfo('./'+name);item.size=len(data);t.addfile(item,io.BytesIO(data))
        req={'jobId':job,'hostId':hashlib.sha256(b'owned-machine').hexdigest(),'archiveSha256':hashlib.sha256(archive.read_bytes()).hexdigest(),'release':'0.9.2-owned','files':{n:hashlib.sha256(b).hexdigest() for n,b in paths.items()},'bots':{'version':3,'bots':[{'id':'owned'}]},'config':{'profiles':[{'id':'owned','apiKey':'OWNED_INSTALLER_KEY'}]}}
        module=runpy.run_path(str(SCRIPT)); module['install'].__globals__['ROOT']=root
        module['install'].__globals__['at']=lambda value:pathlib.Path(value) if str(value).startswith(str(root)) else root/str(value).lstrip('/')
        return temp,root,req,module
    def mocks(self,root,commands,cancel=False,fail_browser=False,simulation=None,cancel_running=False):
        class Process:
            returncode=0;pid=333
            def __init__(self,args,**kwargs):
                commands.append(args)
                if 'ci' in args:
                    release=root/'opt/openbot/releases/0.9.2-owned'
                    for directory in [root/'opt/openbot',root/'opt/openbot/releases',release,release/'deploy/node']:
                        assert directory.stat().st_mode&0o777==0o755, str(directory)
                    deps=release/'node_modules/playwright-core'
                    deps.mkdir(parents=True,mode=0o700)
                    (deps/'package.json').write_text('{"version":"1.62.1"}')
                    (deps/'cli.js').write_text('owned fixture dependency')
                    (deps/'cli.js').chmod(0o600)
                    binary=deps/'owned-executable';binary.write_text('owned fixture executable');binary.chmod(0o700)
                if '--dry-run' in args:
                    plan=next(value.split('=',1)[1] for value in args if value.startswith('OPENBOT_APT_PLAN='))
                    pathlib.Path(plan).write_text(json.dumps(['install','-s','--no-install-recommends','libasound2','libgbm1']))
                if '--simulate' in args:kwargs['stdout'].write((simulation or 'Inst owned-new-package (1.0 local [amd64])\n').encode())
                if fail_browser and '--headless' in args:self.returncode=1
                if 'install' in args and '--no-shell' in args:
                    browser=root/'opt/openbot/browsers/chromium-1234/chrome-linux64/chrome'
                    browser.parent.mkdir(parents=True,exist_ok=True); browser.write_text('#!/bin/sh\n'); browser.chmod(0o755)
                if args[:2]==['systemctl','enable']:
                    (root/'var/lib/openbot/node.json').write_text(json.dumps({'token':'OWNED_INSTALLER_NODE_TOKEN_1234567'}))
                if cancel_running and args[:2]==['apt-get','update']:
                    self.returncode=None;(root/'var/lib/openbot-deploy'/('a'*32+'.cancel')).touch()
                if cancel and args[:2]==['apt-get','update']:(root/'var/lib/openbot-deploy'/('a'*32+'.cancel')).touch()
            def poll(self):return self.returncode
            def wait(self,timeout=None):self.returncode=-15;return self.returncode
        return Process
    def run_owned(self,req,module,root,commands,cancel=False,fail_browser=False,simulation=None,cancel_running=False):
        process=self.mocks(root,commands,cancel,fail_browser,simulation,cancel_running)
        ok=types.SimpleNamespace(returncode=1)
        response=io.BytesIO(b'{"ok":true}')
        output=io.StringIO()
        def checked(args,**kwargs):
            if args[-1]=='--version': return 'Chromium 142.0.0' if args[-2].endswith(('chromium','chrome')) else 'v22.19.0'
            if '-e' in args:return str(root/'opt/openbot/browsers/chromium-1234/chrome-linux64/chrome')
            if args[0]=='dpkg-query': return 'chromium\t142.0.0\tamd64\n'
            raise AssertionError(args)
        with patch('shutil.which',side_effect=lambda name:'/usr/bin/'+name),patch('os.geteuid',return_value=0),patch('pwd.getpwnam',side_effect=KeyError),patch('pwd.getpwuid',side_effect=KeyError),patch('grp.getgrgid',side_effect=KeyError),patch('grp.getgrnam',side_effect=KeyError),patch('os.chown'),patch('socket.socket'),patch('subprocess.run',return_value=ok),patch('subprocess.Popen',process),patch('subprocess.check_output',side_effect=checked),patch('urllib.request.urlopen',return_value=response),contextlib.redirect_stdout(output):
            module['install'](req)
        return output.getvalue()
    def test_full_install_is_scoped_private_and_returns_token_only_on_private_final_channel(self):
        temp,root,req,module=self.fixture();commands=[]
        try:
            output=self.run_owned(req,module,root,commands)
            rows=[json.loads(line) for line in output.splitlines()]
            self.assertEqual([r['phase'] for r in rows if r.get('event')=='progress'],['verify','image','configure','service'])
            self.assertFalse(any('token' in r for r in rows[:-1]));self.assertTrue(rows[-1]['ok'])
            self.assertEqual((root/'var/lib/openbot/config.json').stat().st_mode&0o777,0o600)
            self.assertEqual((root/'var/lib/openbot').stat().st_mode&0o777,0o700)
            self.assertIn('OPENBOT_BROWSER_EXECUTABLE=/usr/bin/chromium',(root/'etc/openbot/node.env').read_text())
            desktop=json.loads((root/'etc/openbot/desktop.json').read_text())
            self.assertEqual(desktop['runtimes'],{'owned':{'socketPath':'/run/openbot-desktops/'+hashlib.sha256(b'owned').hexdigest()[:32]+'.sock'}})
            self.assertEqual(desktop['acceptanceVersion'],'linux-desktop-v1')
            self.assertTrue((root/'etc/systemd/system/openbot-desktops.service').exists())
            self.assertEqual((root/'etc/openbot/desktop.json').stat().st_mode&0o777,0o600)
            self.assertTrue(any(c[0]=='runuser' and 'ci' in c and '--ignore-scripts' in c for c in commands))
            self.assertTrue(any(c[0]=='runuser' and '--headless' in c for c in commands))
            self.assertFalse(any(c[0]=='docker' for c in commands))
            self.assertIn('chromium\t142.0.0',(root/'var/lib/openbot-deploy'/('a'*32+'.packages.tsv')).read_text())
            self.assertEqual(json.loads((root/'var/lib/openbot/config.json').read_text())['profiles'][0]['apiKey'],'OWNED_INSTALLER_KEY')
            self.assertEqual((root/'opt/openbot/current').resolve(),(root/'opt/openbot/releases/0.9.2-owned').resolve())
            self.assertFalse(any(any(x in ['nginx','reboot','restart'] for x in c) for c in commands))
            self.assertEqual(json.loads((root/'var/lib/openbot-deploy'/('a'*32+'.json')).read_text())['status'],'done')
        finally:temp.cleanup()
    def test_existing_install_refuses_before_mutating_or_running_commands(self):
        temp,root,req,module=self.fixture();commands=[]
        try:
            (root/'var/lib/openbot').mkdir();(root/'var/lib/openbot/keep').write_text('unchanged')
            with self.assertRaisesRegex(RuntimeError,'已有 OpenBot'):self.run_owned(req,module,root,commands)
            self.assertEqual(commands,[]);self.assertEqual((root/'var/lib/openbot/keep').read_text(),'unchanged')
        finally:temp.cleanup()
    def test_wrong_host_refuses_before_writes(self):
        temp,root,req,module=self.fixture();commands=[]
        try:
            req['hostId']='wrong'
            with self.assertRaisesRegex(RuntimeError,'身份变化'):self.run_owned(req,module,root,commands)
            self.assertFalse((root/'var/lib/openbot-deploy').exists());self.assertFalse(commands)
        finally:temp.cleanup()
    def test_hash_failure_has_no_service_or_account_effect(self):
        temp,root,req,module=self.fixture();commands=[]
        try:
            req['archiveSha256']='wrong'
            with self.assertRaisesRegex(RuntimeError,'校验失败'):self.run_owned(req,module,root,commands)
            self.assertFalse(commands);self.assertFalse((root/'var/lib/openbot').exists())
        finally:temp.cleanup()
    def test_cancel_checkpoint_prevents_following_configuration_and_service_start(self):
        temp,root,req,module=self.fixture();commands=[]
        try:
            with self.assertRaisesRegex(RuntimeError,'取消'):self.run_owned(req,module,root,commands,cancel=True)
            self.assertTrue(any(c[:2]==['apt-get','update'] for c in commands));self.assertFalse(any(c[0] in ['useradd','groupadd','systemctl'] for c in commands))
            self.assertEqual(json.loads((root/'var/lib/openbot-deploy'/('a'*32+'.json')).read_text())['status'],'interrupted')
        finally:temp.cleanup()
    def test_archive_symlink_is_rejected_before_configuration(self):
        temp,root,req,module=self.fixture();commands=[]
        try:
            archive=root/'var/tmp'/('openbot-'+req['jobId']+'.tgz')
            with tarfile.open(archive,'w:gz') as t:
                m=tarfile.TarInfo('escape');m.type=tarfile.SYMTYPE;m.linkname='/etc/passwd';t.addfile(m)
            req['archiveSha256']=hashlib.sha256(archive.read_bytes()).hexdigest()
            with self.assertRaisesRegex(RuntimeError,'非法类型'):self.run_owned(req,module,root,commands)
            self.assertFalse(commands);self.assertFalse((root/'var/lib/openbot').exists())
        finally:temp.cleanup()

    def test_ubuntu_uses_nonroot_pinned_browser_not_snap(self):
        temp,root,req,module=self.fixture();commands=[]
        try:
            (root/'etc/os-release').write_text('ID=ubuntu\nVERSION_ID=22.04\n')
            self.run_owned(req,module,root,commands)
            downloads=[c for c in commands if '--no-shell' in c]
            self.assertEqual(len(downloads),1);self.assertEqual(downloads[0][:3],['runuser','--user','openbot'])
            self.assertTrue(any(c[-3:]==['install-deps','--dry-run','chromium'] and '/usr/bin/node' in c for c in commands))
            self.assertTrue(any('apt-get' in c and '--simulate' not in c and 'libasound2' in c and 'libgbm1' in c for c in commands))
            apt=[c for c in commands if 'apt-get' in c and 'install' in c]
            self.assertFalse(any('chromium' in c for c in apt))
            self.assertIn('/opt/openbot/browsers/chromium-1234/chrome-linux64/chrome',(root/'etc/openbot/node.env').read_text())
        finally:temp.cleanup()
    def test_sandbox_launch_failure_never_starts_services(self):
        temp,root,req,module=self.fixture();commands=[]
        try:
            with self.assertRaisesRegex(RuntimeError,'部署命令未完成'):self.run_owned(req,module,root,commands,fail_browser=True)
            self.assertFalse(any(c[0]=='systemctl' for c in commands))
            self.assertFalse((root/'etc/openbot').exists())
            self.assertEqual(json.loads((root/'var/lib/openbot-deploy'/('a'*32+'.json')).read_text())['status'],'failed')
        finally:temp.cleanup()
    def test_duplicate_bot_identity_is_rejected_before_mutation(self):
        temp,root,req,module=self.fixture();commands=[]
        try:
            req['bots']['bots'].append({'id':'owned'})
            with self.assertRaisesRegex(RuntimeError,'身份无效或重复'):self.run_owned(req,module,root,commands)
            self.assertFalse(commands);self.assertFalse((root/'var/lib/openbot-deploy').exists())
        finally:temp.cleanup()

    def test_long_bot_ids_have_distinct_bounded_deterministic_socket_paths(self):
        temp,root,req,module=self.fixture();commands=[]
        try:
            ids=['a'*80,'a'*79+'b']
            req['bots']['bots']=[{'id':bot} for bot in ids]
            self.run_owned(req,module,root,commands)
            runtimes=json.loads((root/'etc/openbot/desktop.json').read_text())['runtimes']
            sockets=[runtimes[bot]['socketPath'] for bot in ids]
            self.assertEqual(len(set(sockets)),2)
            for bot,socket in zip(ids,sockets):
                self.assertEqual(socket,'/run/openbot-desktops/'+hashlib.sha256(bot.encode('utf-8')).hexdigest()[:32]+'.sock')
                self.assertLessEqual(len(socket.encode('utf-8')),100)
        finally:temp.cleanup()

    def test_umask077_keeps_public_runtime_readable_and_credentials_private(self):
        temp,root,req,module=self.fixture();commands=[]
        previous=os.umask(0o077)
        try:
            (root/'etc/os-release').write_text('ID=ubuntu\nVERSION_ID=22.04\n')
            self.run_owned(req,module,root,commands)
            release=root/'opt/openbot/releases/0.9.2-owned'
            for directory in [root/'opt/openbot',root/'opt/openbot/releases',release,release/'node_modules',release/'node_modules/playwright-core',root/'opt/openbot/browsers',root/'opt/openbot/browsers/chromium-1234/chrome-linux64']:
                self.assertEqual(directory.stat().st_mode&0o777,0o755,str(directory))
            self.assertEqual((release/'package.json').stat().st_mode&0o777,0o644)
            self.assertEqual((release/'node_modules/playwright-core/cli.js').stat().st_mode&0o777,0o644)
            self.assertEqual((release/'node_modules/playwright-core/owned-executable').stat().st_mode&0o777,0o755)
            self.assertEqual((root/'etc/openbot').stat().st_mode&0o777,0o750)
            for private in ['etc/openbot/desktop.json','etc/openbot/node.env','var/lib/openbot/config.json']:
                self.assertEqual((root/private).stat().st_mode&0o777,0o600,private)
            apt=[c for c in commands if 'apt-get' in c and 'install' in c]
            self.assertTrue(apt);self.assertTrue(all('--no-upgrade' in c and 'NEEDRESTART_MODE=l' in c for c in apt))
            record=root/'var/lib/openbot-deploy'/('a'*32+'.apt-args.json')
            self.assertEqual(module['apt_plan_packages'](json.loads(record.read_text())),['libasound2','libgbm1'])
        finally:os.umask(previous);temp.cleanup()

    def test_apt_simulation_accepts_new_packages_and_rejects_existing_changes(self):
        module=runpy.run_path(str(SCRIPT))
        module['validate_apt_simulation']('Inst libasound2 (1.2.6 Ubuntu:22.04 [amd64])\nConf libasound2 (1.2.6 Ubuntu:22.04 [amd64])\n')
        for plan in ['Inst libc6 [2.35] (2.36 Ubuntu [amd64])\n','Remv existing [1.0]\n','Purg existing [1.0]\n']:
            with self.assertRaisesRegex(RuntimeError,'升级或移除'):module['validate_apt_simulation'](plan)
    def test_playwright_dry_run_only_accepts_recognized_package_argv(self):
        module=runpy.run_path(str(SCRIPT))
        self.assertEqual(module['apt_plan_packages'](['install','-s','--no-install-recommends','libasound2','libgbm1']),['libasound2','libgbm1'])
        for plan in [[],['upgrade'],['install','--no-install-recommends','libgbm1'],['install','-s','--no-install-recommends','--allow-unauthenticated'],['install','-s','--no-install-recommends','libgbm1;touch /tmp/escape']]:
            with self.assertRaisesRegex(RuntimeError,'命令结构无效'):module['apt_plan_packages'](plan)

    def test_unacceptable_apt_simulation_never_executes_install(self):
        for plan in ['Inst existing [1.0] (2.0 local [amd64])\n','Remv existing [1.0]\n']:
            temp,root,req,module=self.fixture();commands=[]
            try:
                with self.assertRaisesRegex(RuntimeError,'升级或移除'):self.run_owned(req,module,root,commands,simulation=plan)
                self.assertFalse(any('apt-get' in c and 'install' in c and '--simulate' not in c for c in commands))
                self.assertFalse(any(c[0] in ['groupadd','useradd','systemctl'] for c in commands))
                self.assertEqual(json.loads((root/'var/lib/openbot-deploy'/('a'*32+'.json')).read_text())['status'],'failed')
            finally:temp.cleanup()
    def test_running_command_cancellation_signals_only_owned_process_group(self):
        temp,root,req,module=self.fixture();commands=[]
        try:
            with patch('os.killpg') as kill_group:
                with self.assertRaisesRegex(RuntimeError,'取消'):self.run_owned(req,module,root,commands,cancel_running=True)
                kill_group.assert_called_once_with(333,module['signal'].SIGTERM)
            self.assertFalse(any(c[0] in ['groupadd','useradd','systemctl'] for c in commands))
            self.assertEqual(json.loads((root/'var/lib/openbot-deploy'/('a'*32+'.json')).read_text())['status'],'interrupted')
        finally:temp.cleanup()
    def test_real_dry_run_recorder_accepts_only_simulation_and_writes_private_argv(self):
        module=runpy.run_path(str(SCRIPT))
        with tempfile.TemporaryDirectory(prefix='openbot-apt-recorder-owned-') as temp:
            root=pathlib.Path(temp); recorder=root/'apt-get';recorder.write_text(module['APT_PLAN_RECORDER'])
            for index,args in enumerate([['install','-s','--no-install-recommends','libasound2','libgbm1'],['upgrade'],['install','-s','--no-install-recommends','--allow-unauthenticated'],['install','-s','--no-install-recommends','libgbm1;touch /tmp/escape']]):
                record=root/(str(index)+'.json')
                result=subprocess.run([sys.executable,str(recorder),*args],env={**os.environ,'OPENBOT_APT_PLAN':str(record)},capture_output=True,text=True)
                if index==0:
                    self.assertEqual(result.returncode,0,result.stderr)
                    self.assertEqual(json.loads(record.read_text()),args)
                    self.assertEqual(record.stat().st_mode&0o777,0o600)
                else:
                    self.assertEqual(result.returncode,64,result.stderr);self.assertFalse(record.exists())

if __name__=='__main__':unittest.main(verbosity=2)
