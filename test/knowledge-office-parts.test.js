'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { extractOfficeText, isOfficePart } = require('../src/knowledge-office-parts');

const sheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const slide = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const relationship = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const op = 'http://schemas.openxmlformats.org/package/2006/relationships';

function parts(files) {
  return new Map(Object.entries(files).map(([name, xml]) => [name, Buffer.from(xml)]));
}

function relations(items) {
  return `<Relationships xmlns="${op}">${items.map(([id, kind, target, mode]) =>
    `<Relationship Id="${id}" Type="${relationship}/${kind}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`).join('')}</Relationships>`;
}

const worksheet = body => `<worksheet xmlns="${sheet}"><sheetData><row>${body}</row></sheetData></worksheet>`;
const presentation = body => `<p:sld xmlns:p="${slide}" xmlns:a="${drawing}"><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`;
const shape = body => `<p:sp><p:txBody><a:p>${body}</a:p></p:txBody></p:sp>`;
const run = text => `<a:r><a:t>${text}</a:t></a:r>`;

function spreadsheet() {
  return parts({
    'xl/workbook.xml': `<workbook xmlns="${sheet}" xmlns:rel="${relationship}"><sheets><sheet name="政策口径" rel:id="r2"/><sheet name="索引" rel:id="r1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': relations([
      ['r1', 'worksheet', 'worksheets/sheet1.xml'],
      ['r2', 'worksheet', '/xl/worksheets/sheet2.xml'],
      ['shared', 'sharedStrings', 'sharedStrings.xml']
    ]),
    'xl/sharedStrings.xml': `<sst xmlns="${sheet}"><si><r><t>公共</t></r><r><t>支出</t></r><rPh><t>注音不应导入</t></rPh></si></sst>`,
    'xl/worksheets/sheet2.xml': worksheet('<c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><r><t>A &amp;</t></r><r><t> B</t></r></is></c><c r="D1"><f>SECRET_FORMULA()</f><v>24.8</v></c><c r="E1" t="b"><v>1</v></c>'),
    'xl/worksheets/sheet1.xml': worksheet('<c t="str"><v>附件&#x4E00;</v></c>')
  });
}

function deck() {
  return parts({
    'ppt/presentation.xml': `<p:presentation xmlns:p="${slide}" xmlns:r="${relationship}"><p:sldIdLst><p:sldId id="400" r:id="r2"/><p:sldId id="301" r:id="r1"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': relations([['r1', 'slide', 'slides/slide1.xml'], ['r2', 'slide', 'slides/slide2.xml']]),
    'ppt/slides/slide1.xml': presentation(shape(run('附录'))),
    'ppt/slides/slide2.xml': presentation(shape(run('制度') + run('说明') + '<a:br/>' + run('办理条件')) +
      '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr>' +
      `<a:tc><a:txBody><a:p>${run('金额')}</a:p></a:txBody></a:tc>` +
      `<a:tc><a:txBody><a:p>${run('300 元')}</a:p></a:txBody></a:tc>` +
      '</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>')
  });
}

test('XLSX follows workbook order and preserves sheet labels, typed values and empty columns', () => {
  assert.deepEqual(extractOfficeText(spreadsheet(), 'xlsx'), { limited: false, sections: [
    { label: '工作表 · 政策口径', text: '公共支出\t\tA & B\t24.8\tTRUE' },
    { label: '工作表 · 索引', text: '附件一' }
  ] });
});

test('PPTX follows presentation order and extracts paragraphs and table rows', () => {
  assert.deepEqual(extractOfficeText(deck(), 'pptx'), { limited: false, sections: [
    { label: '幻灯片 1', text: '制度说明\n办理条件\n金额\t300 元' },
    { label: '幻灯片 2', text: '附录' }
  ] });
});

test('rejects missing targets, external targets, path escapes, and forged namespaces', () => {
  for (const options of [
    ['r2', 'slide', 'https://example.com/sensitive.xml', 'External'],
    ['r2', 'slide', 'slides/../slides/slide2.xml'],
    ['r2', 'slide', 'slides/absent.xml'],
    ['r2', 'worksheet', 'slides/slide2.xml']
  ]) {
    const files = deck();
    files.set('ppt/_rels/presentation.xml.rels', Buffer.from(relations([['r1', 'slide', 'slides/slide1.xml'], options])));
    assert.throws(() => extractOfficeText(files, 'pptx'), { code: 'parse-failed' });
  }
  const files = deck();
  files.set('ppt/slides/slide2.xml', Buffer.from(presentation(shape(run('伪造'))).replace(slide, 'https://example.com/slide')));
  assert.throws(() => extractOfficeText(files, 'pptx'), { code: 'parse-failed' });
});

test('rejects malformed XML, undeclared entities, DTD declarations, and invalid shared strings', () => {
  for (const body of ['<c>', '<c><v>&missing;</v></c>', '<c t="s"><v>99</v></c>']) {
    const files = spreadsheet();
    files.set('xl/worksheets/sheet2.xml', Buffer.from(worksheet(body)));
    assert.throws(() => extractOfficeText(files, 'xlsx'), { code: 'parse-failed' });
  }
  const files = spreadsheet();
  files.set('xl/worksheets/sheet2.xml', Buffer.from('<!DOCTYPE worksheet SYSTEM "https://example.com/external.dtd">' + worksheet('')));
  assert.throws(() => extractOfficeText(files, 'xlsx'), { code: 'parse-failed' });
});

test('marks oversized output and rejects XML nesting beyond its parse budget', () => {
  const files = deck();
  files.set('ppt/slides/slide2.xml', Buffer.from(presentation(Array.from({ length: 12 }, () => shape(run('字'.repeat(2500))).trim()).join(''))));
  const result = extractOfficeText(files, 'pptx');
  assert.equal(result.limited, true);
  assert.equal(result.sections[0].text.length, 24000);
  assert.equal(result.sections[1].text, '附录');
  files.set('ppt/slides/slide2.xml', Buffer.from(presentation('<a:x>'.repeat(130) + '</a:x>'.repeat(130))));
  assert.throws(() => extractOfficeText(files, 'pptx'), { code: 'parse-limit' });
});

test('selects only expected OOXML paths and honors cancellation', () => {
  assert.equal(isOfficePart('xl/worksheets/sheet3.xml', 'xlsx'), true);
  assert.equal(isOfficePart('ppt/_rels/presentation.xml.rels', 'pptx'), true);
  assert.equal(isOfficePart('xl/../worksheets/sheet3.xml', 'xlsx'), false);
  assert.equal(isOfficePart('xl/vbaProject.bin', 'xlsx'), false);
  assert.equal(isOfficePart('ppt/notesSlides/notesSlide1.xml', 'pptx'), false);
  assert.throws(() => extractOfficeText(deck(), 'pptx', { signal: AbortSignal.abort() }), { name: 'AbortError' });
});
