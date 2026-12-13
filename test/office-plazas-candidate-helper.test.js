'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {validate,candidateApp,sourceRoot,evidenceRoot}=require('./office-plazas-candidate-helper');
for(const candidate of [path.join(os.homedir(), 'Applications', 'OpenBot.app'),'/Applications/OpenBot.app','/tmp/openbot-office-plazas-20261023/candidate/OpenBot.app','/private/tmp/other/OpenBot.app',candidateApp+'/../OpenBot.app']) {
 test('reject candidate outside exact admission: '+candidate,()=>assert.throws(()=>validate(candidate,evidenceRoot+'/guard-test',sourceRoot),/exact owned candidate/));
}
test('reject mismatched checkout before any candidate launch',()=>assert.throws(()=>validate(candidateApp,evidenceRoot+'/guard-test','/other/source')));
test('reject external evidence destination before any candidate launch',()=>assert.throws(()=>validate(candidateApp,'/private/tmp/other-evidence',sourceRoot)));

test('reject evidence traversal alias before any candidate launch',()=>assert.throws(()=>validate(candidateApp,evidenceRoot+'/../outside',sourceRoot),/absolute and normalized/));
