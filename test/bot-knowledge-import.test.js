'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { zipSync, strToU8 } = require('fflate');
const { collectKnowledgeDocuments } = require('../src/bot-knowledge-import');

async function fixture(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-knowledge-import-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  return temp;
}

function textPdf(includeText = true) {
  const contents = includeText ? 'BT /F1 14 Tf 30 75 Td (Returns desk: policy thirty days.) Tj ET' : '0 0 40 40 re f';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + contents.length + ' >>\nstream\n' + contents + '\nendstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [index, body] of objects.entries()) {
    offsets.push(String(pdf.length).padStart(10, '0') + ' 00000 n \n');
    pdf += (index + 1) + ' 0 obj\n' + body + '\nendobj\n';
  }
  const xref = pdf.length;
  return pdf + 'xref\n0 ' + offsets.length + '\n' + offsets.join('') +
    'trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
}

test('reads only regular files inside picked folders, ignoring hidden, credentials and aliases', async t => {
  const temp = await fixture(t);
  const dir = path.join(temp, '公司制度');
  await fs.mkdir(path.join(dir, '售后'), { recursive: true });
  await fs.mkdir(path.join(dir, '.hidden'));
  await fs.mkdir(path.join(temp, 'outside'));
  await fs.writeFile(path.join(dir, '售后', '政策.md'), '# 退款\r\n\r\n退款流程三日。');
  await fs.writeFile(path.join(dir, '问答.tsv'), Buffer.concat([Buffer.from([0xff,0xfe]), Buffer.from('问\t答\n核验\t票号', 'utf16le')]));
  await fs.writeFile(path.join(dir, '.hidden', 'do-not-import.txt'), 'hidden body');
  await fs.writeFile(path.join(dir, 'api_keys.txt'), 'credential body');
  await fs.writeFile(path.join(dir, 'mistake.txt'), '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----');
  await fs.writeFile(path.join(dir, 'broken.txt'), Buffer.from([0x81]));
  await fs.writeFile(path.join(dir, 'ignore.html'), '<script>evil()</script>');
  await fs.writeFile(path.join(temp, 'outside', 'private.md'), 'OUTSIDE');
  await fs.symlink(path.join(temp, 'outside'), path.join(dir, 'outside-link'));
  await fs.symlink(path.join(temp, 'outside', 'private.md'), path.join(dir, 'outside.md'));
  const result = await collectKnowledgeDocuments({ selectedPaths: [dir], directory: true });
  assert.equal(result.files, 2);
  assert.deepEqual(result.documents.sort((a,b) => a.source.localeCompare(b.source)), [
    {title:'政策.md', body:'# 退款\n\n退款流程三日。', source:'公司制度/售后/政策.md'},
    {title:'问答.tsv', body:'问\t答\n核验\t票号', source:'公司制度/问答.tsv'},
  ].sort((a,b) => a.source.localeCompare(b.source)));
  const reasons = Object.fromEntries(result.skipped.map(item => [path.basename(item.file), item.reason]));
  assert.deepEqual(reasons, {'.hidden':'hidden','api_keys.txt':'secret','mistake.txt':'secret','broken.txt':'encoding',
    'outside-link':'symlink','outside.md':'symlink','ignore.html':'unsupported'});
  assert(!JSON.stringify(result).includes(temp));
  assert.equal((await collectKnowledgeDocuments({selectedPaths:[path.join(dir,'outside.md')],directory:false})).skipped[0].reason, 'symlink');
});

test('chunks on paragraph boundaries or Unicode boundaries and skips an overlarge selected file', async t => {
  const temp = await fixture(t);
  const file = path.join(temp, '政策.txt'), big = path.join(temp, '大型.txt');
  await fs.writeFile(file, '甲'.repeat(4400) + '\n\n' + '🧭'.repeat(6000));
  await fs.writeFile(big, Buffer.alloc(4 * 1024 * 1024 + 1));
  const result = await collectKnowledgeDocuments({ selectedPaths: [file, big, file], directory: false });
  assert.equal(result.files, 1);
  assert.deepEqual(result.skipped, [{file:'大型.txt',reason:'size-limit'}]);
  assert.equal(result.documents.length, 3);
  assert.equal(result.documents[0].body, '甲'.repeat(4400));
  assert.equal(result.documents.map(doc => doc.body).slice(1).join(''), '🧭'.repeat(6000));
  assert(result.documents.every(doc => doc.body.length <= 6000 && Buffer.from(doc.body).toString() === doc.body));
});

test('tracks the same source through folder and file pickers and distinguishes matching basenames', async t => {
  const temp = await fixture(t);
  const policies = path.join(temp, 'policies'), archive = path.join(temp, 'archive');
  const first = path.join(policies, 'handbook.md'), second = path.join(archive, 'handbook.md');
  await Promise.all([fs.mkdir(policies), fs.mkdir(archive)]);
  await Promise.all([fs.writeFile(first, 'Original policy'), fs.writeFile(second, 'Archived policy')]);
  const folder = await collectKnowledgeDocuments({ selectedPaths: [policies], directory: true, trackSources: true });
  await fs.writeFile(first, 'Revised policy');
  const files = await collectKnowledgeDocuments({ selectedPaths: [first, second], directory: false, trackSources: true });
  const [fromFolder] = folder.sourceGroups;
  const [fromFile, fromArchive] = files.sourceGroups;
  assert.match(fromFolder.id, /^[a-f0-9]{64}$/);
  assert.equal(fromFolder.id, fromFile.id);
  assert.notEqual(fromFile.id, fromArchive.id);
  assert.equal(fromFolder.label, 'policies/handbook.md');
  assert.equal(fromFile.label, 'handbook.md');
  assert.equal(fromFile.complete, true);
  assert.equal(fromFile.documents[0].body, 'Revised policy');
  assert.deepEqual(files.sourceGroups.flatMap(source => source.documents), files.documents);
  assert(!JSON.stringify({ folder, files }).includes(temp));
});

test('reports truncated sources as incomplete and omits empty or failed sources', async t => {
  const temp = await fixture(t);
  const workbook = path.join(temp, 'limits.xlsx');
  const empty = path.join(temp, 'empty.md'), invalid = path.join(temp, 'invalid.xlsx');
  const sheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relationship = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageRelationship = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const cellText = 'A'.repeat(6000);
  await Promise.all([
    fs.writeFile(workbook, zipSync({
      'xl/workbook.xml': strToU8(`<workbook xmlns="${sheet}" xmlns:r="${relationship}"><sheets><sheet name="Limits" r:id="r1"/></sheets></workbook>`),
      'xl/_rels/workbook.xml.rels': strToU8(`<Relationships xmlns="${packageRelationship}"><Relationship Id="r1" Type="${relationship}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      'xl/worksheets/sheet1.xml': strToU8(`<worksheet xmlns="${sheet}"><sheetData><row><c t="str"><v>${cellText}truncated</v></c></row></sheetData></worksheet>`),
    })),
    fs.writeFile(empty, ' \n '),
    fs.writeFile(invalid, 'invalid ZIP'),
  ]);
  const result = await collectKnowledgeDocuments({ selectedPaths: [workbook, empty, invalid], directory: false, trackSources: true });
  assert.equal(result.sourceGroups.length, 1);
  assert.equal(result.sourceGroups[0].complete, false);
  assert.equal(result.sourceGroups[0].label, 'limits.xlsx');
  assert.equal(result.sourceGroups[0].documents[0].body, cellText);
  assert.deepEqual(result.skipped, [
    { file: 'limits.xlsx', reason: 'selection-limit' },
    { file: 'empty.md', reason: 'empty' },
    { file: 'invalid.xlsx', reason: 'parse-failed' },
  ]);
});

test('returns a bounded receipt even when a selected filesystem stops responding', async t => {
  const temp = await fixture(t);
  const filename = path.join(temp, 'delayed.txt');
  let release, reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  const original = fs.lstat;
  t.mock.method(fs, 'lstat', (item, ...args) => {
    if (item !== filename) return original(item, ...args);
    reached();
    return new Promise(resolve => { release = resolve; });
  });
  t.mock.timers.enable({apis: ['setTimeout']});
  const importWork = collectKnowledgeDocuments({selectedPaths:[filename],directory:false});
  await waiting;
  t.mock.timers.tick(45_000);
  assert.deepEqual(await importWork, {files:0,documents:[],skipped:[{file:'',reason:'selection-limit'}]});
  release({isSymbolicLink:() => true});
});

test('keeps completed source groups in a deadline receipt and excludes any late file', async t => {
  const temp = await fixture(t);
  const first = path.join(temp, 'first.md'), second = path.join(temp, 'second.md');
  await Promise.all([fs.writeFile(first, 'Imported before deadline'), fs.writeFile(second, 'Read after deadline')]);
  let release, reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  const original = fs.lstat;
  t.mock.method(fs, 'lstat', (item, ...args) => {
    if (item !== second || release) return original(item, ...args);
    reached();
    return new Promise(resolve => { release = resolve; });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = collectKnowledgeDocuments({ selectedPaths: [first, second], directory: false, trackSources: true });
  await waiting;
  t.mock.timers.tick(45_000);
  const receipt = await pending;
  const snapshot = structuredClone(receipt);
  assert.equal(receipt.files, 1);
  assert.equal(receipt.sourceGroups.length, 1);
  assert.equal(receipt.sourceGroups[0].complete, true);
  assert.equal(receipt.sourceGroups[0].label, 'first.md');
  assert.deepEqual(receipt.skipped, [{ file: '', reason: 'selection-limit' }]);
  release(await original(second));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(receipt, snapshot);
});

test('extracts DOCX paragraphs without resolving external resources and reads the PDF text layer', { skip: process.platform !== 'darwin' }, async t => {
  const temp = await fixture(t);
  const docx = path.join(temp, '文件.docx'), xxe = path.join(temp, '阻止.docx'), pdf = path.join(temp, '指南.pdf');
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  await fs.writeFile(docx, zipSync({ 'word/document.xml': strToU8('<w:document xmlns:w="' + word + '"><w:body>' +
    '<w:p><w:r><w:t>差旅审批</w:t></w:r></w:p><w:p><w:r><w:t>须提交票据</w:t></w:r></w:p></w:body></w:document>'),
    'word/_rels/document.xml.rels':strToU8('<Relationship Target="http://127.0.0.1:9/sentinel" TargetMode="External"/>') }));
  await fs.writeFile(xxe, zipSync({ 'word/document.xml': strToU8('<!DOCTYPE w:document [<!ENTITY value SYSTEM "file:///etc/hosts">]>' +
    '<w:document xmlns:w="' + word + '"><w:p><w:r><w:t>&value;</w:t></w:r></w:p></w:document>') }));
  await fs.writeFile(pdf, textPdf());
  const noText = path.join(temp, '扫描件.pdf');
  await fs.writeFile(noText, textPdf(false));
  const result = await collectKnowledgeDocuments({ selectedPaths: [docx, xxe, pdf, noText], directory: false });
  assert.deepEqual(result.skipped, [{file:'阻止.docx',reason:'parse-failed'}, {file:'扫描件.pdf',reason:'empty'}]);
  assert.equal(result.files, 2);
  assert.equal(result.documents[0].body, '差旅审批\n\n须提交票据');
  assert.match(result.documents[1].body, /Returns desk: policy thirty days\./);
  assert.equal(result.documents[1].source, '指南.pdf');
});
