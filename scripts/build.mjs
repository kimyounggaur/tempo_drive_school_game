import {build} from 'esbuild';
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname} from 'node:path';

const offline = process.env.NIGHT_GP_OFFLINE_OUTPUT || 'dist/Night_GP_offline.html';
const v02 = await readFile('input/v02.html', 'utf8');
const match = v02.match(/ORIGINAL='([^']+)'/);
if (!match) throw new Error('Cannot locate the original practice HTML');
const legacy = Buffer.from(match[1], 'base64');
const expected = 'e092cc06400de3ea4e0fa4d2503abbf830d68ae6134f3b819292c0047b6e57e5';
if (createHash('sha256').update(legacy).digest('hex') !== expected) throw new Error('Original practice hash changed');
const shell = await readFile('src/shell.html', 'utf8');
const css = await readFile('src/hud.css', 'utf8');
const blob = (id, data) => '<script type="application/octet-stream" id="asset-'+id+'">'+data+'</script>';
const result = await build({
  entryPoints:['src/main.mjs'], bundle:true, target:['chrome110','safari16'],
  charset:'utf8', minify:true, format:'iife', write:false, legalComments:'inline'
});
const js = result.outputFiles[0].text;
if (/<\/script[\s>]/i.test(js)) throw new Error('Unexpected script closing tag inside bundle');
const instruction = (scripts) => shell.replace('<!-- STYLES -->', () => '<style>'+css+'</style>')
  .replace('<!-- SCRIPTS -->', () => scripts);
const assets = ['car','track'];
await mkdir('dist/assets', {recursive:true});
await mkdir(dirname(offline), {recursive:true});
await Promise.all(assets.map(asset => copyFile('assets/'+asset+'.glb','dist/assets/'+asset+'.glb')));
await copyFile('input/car.glb','dist/assets/car-garage.glb');
await writeFile('dist/game.js',js);
await writeFile('dist/index.html',instruction(blob('legacy',match[1])+'\n<script src="game.js" defer></script>'));
const standalone = await Promise.all(assets.map(async asset => blob(asset,(await readFile('assets/'+asset+'.glb')).toString('base64'))));
const portable = instruction([blob('legacy',match[1]),...standalone,'<script>'+js+'</script>'].join('\n'));
await writeFile(offline,portable);
console.log('Packaged Night GP web and offline builds', Buffer.byteLength(portable), 'bytes offline');
