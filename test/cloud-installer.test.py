import unittest, tempfile, pathlib, json, hashlib, tarfile, io, runpy, types, contextlib
from unittest.mock import patch

SCRIPT=pathlib.Path(__file__).resolve().parents[1]/'deploy/desktop/install.py'

class InstallerTests(unittest.TestCase):
    def fixture(self):
        temp=tempfile.TemporaryDirectory(prefix='openbot-installer-owned-'); root=pathlib.Path(temp.name)
        for p in ['etc/systemd/system','var/tmp','var/lib','opt']: (root/p).mkdir(parents=True,exist_ok=True)
        (root/'etc/machine-id').write_text('owned-machine')
        paths={'deploy/node/entrypoint.sh':b'#!/bin/sh\n','deploy/node/run-container.sh':b'#!/bin/sh\n','deploy/node/openbot-node.service':b'[Unit]\n','package.json':b'{"version":"0.9.2"}\n'}
        job='a'*32; archive=root/'var/tmp'/('openbot-'+job+'.tgz')
        with tarfile.open(archive,'w:gz') as t:
            for name,data in paths.items():
                item=tarfile.TarInfo('./'+name);item.size=len(data);t.addfile(item,io.BytesIO(data))
        req={'jobId':job,'hostId':hashlib.sha256(b'owned-machine').hexdigest(),'archiveSha256':hashlib.sha256(archive.read_bytes()).hexdigest(),'release':'0.9.2-owned','files':{n:hashlib.sha256(b).hexdigest() for n,b in paths.items()},'bots':{'version':3,'bots':[{'id':'owned'}]},'config':{'profiles':[{'id':'owned','apiKey':'OWNED_INSTALLER_KEY'}]}}
        module=runpy.run_path(str(SCRIPT)); module['install'].__globals__['ROOT']=root
        return temp,root,req,module
    def mocks(self,root,commands,cancel=False):
        class Process:
            returncode=0;pid=333
            def __init__(self,args,**kwargs):
                commands.append(args)
                if args[:2]==['systemctl','enable']:
                    (root/'var/lib/openbot/node.json').write_text(json.dumps({'token':'OWNED_INSTALLER_NODE_TOKEN_1234567'}))
                if cancel and args[:2]==['docker','build']:(root/'var/lib/openbot-deploy'/('a'*32+'.cancel')).touch()
            def poll(self):return self.returncode
        return Process
    def run_owned(self,req,module,root,commands,cancel=False):
        process=self.mocks(root,commands,cancel)
        ok=types.SimpleNamespace(returncode=1)
        response=io.BytesIO(b'{"ok":true}')
        output=io.StringIO()
        def checked(args,**kwargs):
            return 'sha256:'+'b'*64 if args[:3]==['docker','image','inspect'] else '/ms-playwright/chromium-1234/chrome-linux/chrome'
        with patch('os.geteuid',return_value=0),patch('pwd.getpwnam',side_effect=KeyError),patch('pwd.getpwuid',side_effect=KeyError),patch('grp.getgrgid',side_effect=KeyError),patch('grp.getgrnam',side_effect=KeyError),patch('os.chown'),patch('socket.socket'),patch('subprocess.run',return_value=ok),patch('subprocess.Popen',process),patch('subprocess.check_output',side_effect=checked),patch('urllib.request.urlopen',return_value=response),contextlib.redirect_stdout(output):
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
            self.assertIn('/ms-playwright/chromium-1234/chrome-linux/chrome',(root/'etc/openbot/node.env').read_text())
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
            self.assertTrue(any(c[:2]==['docker','build'] for c in commands));self.assertFalse(any(c[0] in ['useradd','groupadd','systemctl'] for c in commands))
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

if __name__=='__main__':unittest.main(verbosity=2)
