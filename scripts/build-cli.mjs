// Run after npm ci --omit=dev --ignore-scripts with an official Node 26.14 build.
// A read-only SEA virtual filesystem preserves ESM imports, package metadata,
// role prompts and dependency licenses without a loader or an extraction step.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { zipFiles } from 'node:zlib';

const platform = { win32:'windows', linux:'linux', darwin:'darwin' }[process.platform];
const arch = { x64:'amd64', arm64:'arm64' }[process.arch];
assert.ok(platform && arch, 'Unsupported release platform');
const name = 'kalut-' + platform + '-' + arch + (platform === 'windows' ? '.exe' : '');
if (process.argv[2]) assert.equal(name, process.argv[2], 'Host architecture did not match the release target');
const output = resolve('dist',name);
const { version } = JSON.parse(await readFile('package.json','utf8'));
const temporary = await mkdtemp(join(tmpdir(),'kalut-sea-'));
try {
  const files = ['package.json','NOTICE','LICENSE'];
  for (const dir of ['src','bin','agents','node_modules']) {
    for (const entry of await readdir(dir,{ recursive:true, withFileTypes:true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath,entry.name);
      if (dir === 'node_modules' && !/\.(?:[cm]?js|json)$|^(?:license|notice|copying)(?:\.|$)/i.test(entry.name)) continue;
      if (dir !== 'node_modules' && !/\.(?:mjs|md)$/.test(entry.name)) continue;
      files.push(path);
    }
  }
  const vfsArchive = join(temporary,'modules.zip');
  await pipeline(zipFiles(files.sort().map(path => [path, path.split(sep).join('/')])), createWriteStream(vfsArchive));
  const main = join(temporary,'main.mjs');
  await writeFile(main, "import './bin/kalut-review.mjs';\n");
  const config = join(temporary,'sea.json');
  await writeFile(config, JSON.stringify({
    main, mainFormat:'module', output, useVfs:true, vfsArchive,
    execArgvExtension:'none', disableExperimentalSEAWarning:true,
  }));
  await mkdir('dist',{recursive:true});
  execFileSync(process.execPath,['--build-sea',config],{stdio:'inherit'});
  if (platform === 'darwin') execFileSync('codesign',['--force','--sign','-',output],{stdio:'inherit'});
  // Run outside the checkout to catch accidentally unbundled resources.
  const installed = execFileSync(output,['--version'],{cwd:temporary,encoding:'utf8'}).trim();
  assert.equal(installed,version);
  console.log('Verified ' + name + ' ' + version);
} finally {
  await rm(temporary,{recursive:true,force:true});
}
