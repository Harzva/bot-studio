'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { spawn } = require('node:child_process');
const { zipSync, strToU8 } = require('fflate');

// A tiny, local document proves that the prepared engine can load its resources
// and export a complete PDF before installation is published. No user file,
// network service, App window or model is involved.
function smokeDocument() {
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>OpenBot Office component check</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>')
  }, { level: 1 }));
}

async function smokeOfficeEngine(packageDir, { signal, timeoutMs = 30000 } = {}) {
  signal?.throwIfAborted();
  const scratch = await fsp.mkdtemp(path.join(path.dirname(packageDir), '.office-smoke-'));
  try {
    const input = path.join(scratch, 'check.docx'), output = path.join(scratch, 'check.pdf');
    const profile = path.join(scratch, 'profile');
    await fsp.mkdir(profile, { mode: 0o700 });
    await fsp.writeFile(input, smokeDocument(), { flag: 'wx', mode: 0o600 });
    const metadata = JSON.parse(await fsp.readFile(path.join(packageDir, 'prebuilds.json'), 'utf8'));
    // The manager already verified this complete pinned inventory and signature.
    const executable = path.join(packageDir, metadata.engine.executable);
    const program = path.join(packageDir, metadata.engine.programDirectory);
    await new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const child = spawn(executable, ['--program-directory', program, '--input-path', input,
        '--output-path', output, '--profile-directory', profile, '--max-output-bytes', '2097152',
        '--max-image-resolution', '96', '--format', 'pdf', '--recalculate', 'false'], {
        cwd: scratch, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: profile, TMPDIR: profile,
          LANG: 'en_US.UTF-8', SAL_DISABLE_PRINTERLIST: '1', SAL_DISABLE_DEFAULTPRINTER: '1' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let failure, outputBytes = 0;
      const stop = error => { failure ||= error; child.kill('SIGKILL'); };
      const abort = () => stop(signal.reason);
      const timer = setTimeout(() => stop(new Error('Office component conversion check timed out.')), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {
        outputBytes += data.length;
        if (outputBytes > 65536) stop(new Error('Office component check output exceeded its limit.'));
      });
      child.once('error', error => { failure ||= error; });
      child.once('close', (code, exitSignal) => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (failure || code !== 0 || exitSignal) reject(failure || new Error('Office component could not convert the check document.'));
        else resolve();
      });
    });
    signal?.throwIfAborted();
    const stat = await fsp.lstat(output);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 32 || stat.size > 2097152) throw new Error('Office component produced an invalid check file.');
    const pdf = await fsp.readFile(output);
    if (!pdf.subarray(0, 8).toString().startsWith('%PDF-') || !pdf.subarray(-1024).toString().trimEnd().endsWith('%%EOF')) throw new Error('Office component produced an incomplete PDF.');
    return { converted: true, bytes: pdf.length };
  } finally { await fsp.rm(scratch, { recursive: true, force: true }); }
}

module.exports = { smokeOfficeEngine, smokeDocument };
