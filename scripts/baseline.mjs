import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const reference = readFileSync('input/v02.html', 'utf8');
const snippet = [...reference.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1])
  .find(script => script.includes('class Lap'));
const scope = {module:{exports:{}}};
vm.runInNewContext(snippet, scope);
const {Lap} = scope.module.exports;
const lap = new Lap(0);
const clicks = [];
function pump(until) { lap.schedule(until, beat => clicks.push({...beat})); }
for (let time = 0; time <= 24.01; time += .01) {
  pump(time + .03);
  const e = lap.current(time);
  if (e && !e.adapt && e.result === null && time >= e.t) {
    lap.tap(e.t);
    if (e.phaseBeat === 4 && e.phase < 3) lap.request(e.phase === 2 ? -1 : 1, time);
  }
  lap.advance(time);
}
assert.equal(lap.summary().on, 16);
assert.equal(lap.summary().total, 16);
assert.equal(lap.summary().boosts, 1);
assert.equal(lap.shiftLog.length, 3);
assert.equal(lap.end, 24);
const source = Buffer.from(reference.match(/ORIGINAL='([^']+)'/)[1], 'base64');
const legacySha256 = createHash('sha256').update(source).digest('hex');
assert.equal(legacySha256, 'e092cc06400de3ea4e0fa4d2503abbf830d68ae6134f3b819292c0047b6e57e5');
console.log(JSON.stringify({baseline:'v0.2', clicks:clicks.map(({t,gear,phase,adapt})=>({t,gear,phase,adapt})), end:lap.end, summary:lap.summary(), legacySha256},null,2));
