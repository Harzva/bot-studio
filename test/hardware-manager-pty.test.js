'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

test('real macOS stty on a synthetic PTY preserves bounded silent reads and restores persistent settings', { skip: process.platform !== 'darwin' }, () => {
  const script = String.raw`
import os, pty, termios, subprocess, json, sys
master, slave = pty.openpty()
port = os.ttyname(slave)
before = termios.tcgetattr(slave)
node = r'''
const fs = require('node:fs');
const { HardwareManager, deviceId } = require('./src/hardware-manager');
const usb = {vendorId:0x1234,productId:0x5678,serialNumber:'synthetic-pty-only',locationId:'1'};
const item = {id:deviceId(usb),usb,name:'Synthetic PTY',port:'/dev/cu.fixture-pty',vendorId:usb.vendorId,productId:usb.productId};
const actual = process.argv[1];
const manager = new HardwareManager({platform:'darwin',probeMs:100,discover:async()=>[item],run:async()=>'',
  io:{lstat:()=>fs.promises.lstat(actual),open:(_port,flags)=>fs.promises.open(actual,flags)}});
(async()=>{
  const result = await manager.probe(item.id);
  await manager.dispose();
  console.log(JSON.stringify({status:result.devices[0].serial.status,error:result.devices[0].serial.error||null}));
})().catch(()=>{process.exitCode=1;});
'''
try:
  result = subprocess.run([sys.argv[1], '-e', node, port], cwd=sys.argv[2], capture_output=True, text=True, timeout=8)
  after = termios.tcgetattr(slave)
  # Darwin sets PENDIN after tcsetattr to reprocess pending input; it is transient
  # kernel state rather than a persistent user-selected serial setting.
  before[3] &= ~termios.PENDIN
  after[3] &= ~termios.PENDIN
  print(json.dumps({'completed':True,'exitCode':result.returncode,'probe':json.loads(result.stdout) if result.stdout.strip() else None,
                    'persistentSettingsRestored':before==after,'stderrEmpty':not result.stderr.strip()}))
except subprocess.TimeoutExpired:
  print(json.dumps({'completed':False}))
finally:
  os.close(slave)
  os.close(master)
`;
  const output = execFileSync('/usr/bin/python3', ['-c', script, process.execPath, path.resolve(__dirname, '..')], { encoding: 'utf8', timeout: 12000 });
  const result = JSON.parse(output);
  assert.deepEqual(result, { completed: true, exitCode: 0, probe: { status: 'silent', error: null }, persistentSettingsRestored: true, stderrEmpty: true });
});
