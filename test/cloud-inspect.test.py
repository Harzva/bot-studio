import pathlib, runpy, types, unittest
from unittest.mock import patch

SCRIPT=pathlib.Path(__file__).resolve().parents[1]/'deploy/desktop/inspect.py'

class InspectMemoryTests(unittest.TestCase):
    def inspect_memory(self, memory, namespaces=('net:[1]','net:[1]')):
        module=runpy.run_path(str(SCRIPT))
        module['inspect'].__globals__['version_of_node']=lambda:(22,19,0)
        module['inspect'].__globals__['command']=lambda args:True
        def read(file,*args,**kwargs):
            if str(file)=='/proc/meminfo':return memory
            if str(file)=='/etc/os-release':return 'ID=ubuntu\nVERSION_ID=22.04\n'
            if str(file)=='/etc/machine-id':return 'owned-inspect-machine'
            raise AssertionError(file)
        with patch('pathlib.Path.read_text',read),patch('pathlib.Path.read_bytes',return_value=b'owned-inspect-machine'),patch('pathlib.Path.exists',lambda file:str(file)=='/run/systemd/system'),patch('pathlib.Path.is_symlink',return_value=False),patch('os.uname',return_value=types.SimpleNamespace(nodename='owned-host',machine='x86_64')),patch('os.geteuid',return_value=0),patch('shutil.which',return_value='/usr/bin/owned'),patch('shutil.disk_usage',return_value=types.SimpleNamespace(free=20*1024**3)):
            with patch('os.readlink',side_effect=namespaces):
                return module['inspect']()
    def memory_check(self,result):
        return next(check for check in result['checks'] if check['name']=='至少 512 MiB 当前可用内存')
    def test_511_mib_available_is_rejected_even_on_large_total_memory(self):
        result=self.inspect_memory('MemTotal: 8388608 kB\nMemAvailable: 523264 kB\n')
        self.assertTrue(result['ok']);self.assertFalse(result['ready'])
        self.assertEqual(result['facts']['memoryGiB'],8.0)
        self.assertEqual(result['facts']['availableMemoryMiB'],511)
        self.assertFalse(self.memory_check(result)['ok'])
    def test_512_mib_available_passes_without_five_gib_total(self):
        result=self.inspect_memory('MemTotal: 1782579 kB\nMemAvailable: 524288 kB\n')
        self.assertTrue(result['ok']);self.assertTrue(result['ready'])
        self.assertEqual(result['facts']['memoryGiB'],1.7)
        self.assertEqual(result['facts']['availableMemoryMiB'],512)
        self.assertTrue(self.memory_check(result)['ok'])
        self.assertTrue(any(check['name']=='至少 10 GiB 可用磁盘' for check in result['checks']))
    def test_memtotal_without_memavailable_is_rejected(self):
        result=self.inspect_memory('MemTotal: 8388608 kB\nMemFree: 7340032 kB\n')
        self.assertTrue(result['ok']);self.assertFalse(result['ready'])
        self.assertEqual(result['facts']['memoryGiB'],8.0)
        self.assertIsNone(result['facts']['availableMemoryMiB'])
        self.assertFalse(self.memory_check(result)['ok'])

    def test_ssh_in_another_network_namespace_refuses_before_installation(self):
        result=self.inspect_memory('MemTotal: 8388608 kB\nMemAvailable: 7340032 kB\n',('net:[2]','net:[1]'))
        self.assertTrue(result['ok']);self.assertFalse(result['ready'])
        self.assertFalse(result['facts']['sameNetworkNamespace'])
        self.assertFalse(next(c for c in result['checks'] if c['name']=='SSH 与主机服务网络一致')['ok'])

    def test_unknown_network_namespace_is_not_assumed_reachable(self):
        result=self.inspect_memory('MemTotal: 8388608 kB\nMemAvailable: 7340032 kB\n',OSError('unavailable'))
        self.assertTrue(result['ok']);self.assertFalse(result['ready'])
        self.assertFalse(result['facts']['sameNetworkNamespace'])

if __name__=='__main__':unittest.main(verbosity=2)
