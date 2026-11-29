import test from 'node:test';
import assert from 'node:assert/strict';
import { COURSE, G, Lap } from '../src/lap.mjs';

function near(actual, expected, tolerance = 1e-8) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

// Realistic 100 ms audio scheduler with 10 ms UI polling.
// Timing offsets use fractional beats so one fixture can cover every tempo.
function runCourse({ practice = false, offsets = () => 0, assistPhase = -1 } = {}) {
  const lap = new Lap(0, { practice });
  const actions = [];
  const bookings = [];
  for (let ms = 0; ms <= 28000; ms += 10) {
    const t = ms / 1000;
    lap.schedule(t + .1, beat => {
      if (!beat.adapt) {
        const error = offsets(beat);
        if (error != null) actions.push(beat.t + beat.dt * error);
      }
    }, t);
    const e = lap.current(t);
    if (e && e.phaseBeat === 4 && e.phase + 1 < lap.course.length && !bookings.includes(e.phase)) {
      assert(lap.request(lap.course[e.phase + 1] - e.gear, t, e.phase === assistPhase));
      bookings.push(e.phase);
    }
    while (actions.length && actions[0] <= t + 1e-8) lap.tap(actions.shift());
    lap.advance(t);
    if (lap.finished && t >= lap.end) break;
  }
  assert(lap.finished);
  return lap;
}

test('standard lap: four equal arc-length sections; audible cadence, counts, results and boost cutoff', () => {
  const lap = runCourse({ assistPhase: 1 });
  assert.deepEqual(lap.course, COURSE);
  const gates = [[0,0], [8,.25], [14,.5], [18,.75], [24,1]];
  for (const [time, position] of gates) near(lap.fraction(time), position);
  for (const [time, position] of [[4,.125], [11,.375], [16,.625], [21,.875]]) near(lap.fraction(time), position);
  near(((lap.fraction(24) - lap.fraction(18)) / 6) / ((lap.fraction(18) - lap.fraction(14)) / 4), 2/3);
  assert.deepEqual(lap.shiftLog.map(s => [s.gear,s.index,s.t]), [[2,8,8],[3,16,14],[2,24,18]]);
  assert.equal(lap.end,24);
  assert.equal(lap.events.length,32);
  for (let i=1; i<lap.events.length; i++) near(lap.events[i].t-lap.events[i-1].t,lap.events[i-1].dt);
  assert.equal(lap.events.filter(e => e.adapt).length,16);
  assert.deepEqual(lap.summary(), {
    on:16,early:0,late:0,miss:0,total:16,boosts:1,help:1,
    recovery: [{gear:2,evaluated:4,firstOn:1},{gear:3,evaluated:4,firstOn:1},{gear:2,evaluated:4,firstOn:1}]
  });
  near(lap.boostUntil,18);
});

test('deceleration practice begins at halfway, uses 120→80, and has one recovery result', () => {
  const lap=runCourse({practice:true,assistPhase:0});
  assert.deepEqual(lap.course,[3,2]);
  assert.equal(lap.events[0].gear,3);
  assert.equal(lap.events[0].t,0);
  assert.equal(lap.fraction(-2),.5);
  assert.deepEqual(lap.shiftLog.map(e=>[e.gear,e.t]),[[2,4]]);
  near(lap.fraction(4),.75);
  near(lap.fraction(10),1);
  assert.equal(lap.end,10);
  assert.equal(lap.events.filter(b=>b.adapt).length,8);
  assert.deepEqual(lap.summary(),{
    on:8,early:0,late:0,miss:0,total:8,boosts:1,help:1,recovery:[{gear:2,evaluated:4,firstOn:1}]
  });
  const fresh=new Lap();
  assert.equal(fresh.progress,0);
  assert.equal(fresh.summary().total,0);
  assert.equal(fresh.boosts,0);
});

test('120 BPM inclusive tap windows, duplicates, and outside taps', () => {
  for (const [millis,grade] of [[-121,'outside'],[-120,'early'],[-61,'early'],[-60,'on'],[0,'on'],[60,'on'],[61,'late'],[120,'late'],[121,'outside']]) {
    const lap=new Lap(0,{practice:true});
    lap.schedule(2.2,undefined,1.98);
    assert.equal(lap.tap(2+millis/1000),grade);
    if (grade!=='outside') assert.equal(lap.tap(2+millis/1000),'duplicate');
    lap.advance(2.2);
    assert.equal(lap.summary().total,1);
    assert.equal(lap.summary().miss,grade==='outside'?1:0);
  }
});

test('mixed input changes recovery and boost without modifying the course or music', () => {
  const accurate=runCourse();
  const mixed=runCourse({offsets: e => [null,.15,-.16,0][e.phaseBeat%4]});
  assert.deepEqual(mixed.events.map(e=>e.t), accurate.events.map(e=>e.t));
  assert.deepEqual(mixed.summary().recovery.map(r=>r.firstOn),[4,4,4]);
  for (const name of ['on','early','late','miss']) assert.equal(mixed.summary()[name],4);
  assert.equal(mixed.boosts,0);
  const second=runCourse({offsets:e=>e.phase===3&&e.phaseBeat===4?null:0});
  assert.equal(second.summary().recovery[2].firstOn,2);
});

test('old downbeat sealed at 7.90: late booking targets 12 and follows the published distance fixture', () => {
  const lap=new Lap();
  lap.schedule(7.5,undefined,7.4);
  near(lap.fraction(7.90),.246875);
  lap.schedule(8,undefined,7.90);
  assert(lap.request(1,7.92));
  assert.equal(lap.pendingShift(7.99).time,12);
  near(lap.fraction(7.90),.246875);
  near(lap.fraction(8),.24695121951219513);
  near(lap.fraction(10),.24847560975609756);
  lap.schedule(12,undefined,11.9);
  near(lap.fraction(12),.25);
  assert.equal(lap.current(11.99).gear,1);
  assert.equal(lap.current(12).gear,2);
  assert.equal(lap.events.filter(e=>e.phase===0&&!e.adapt).length,8);
});

test('cancelling an inaudible boundary rebuilds clicks once and reanchors from the visible position', () => {
  const lap=new Lap();
  lap.schedule(4.1,undefined,4);
  lap.request(1,4,true);
  lap.schedule(8.05,undefined,7.9);
  const cancelled=[];
  assert(lap.request(-1,7.98,false,t=>cancelled.push(t),7.97));
  near(lap.fraction(7.97),.2490625);
  near(lap.fraction(8),.2490625+.0009375*.03/4.03);
  assert.deepEqual(cancelled,[8]);
  assert.equal(lap.summary().help,0);
  assert(lap.request(1,7.99));
  assert.equal(lap.queue.time,12);
  lap.schedule(12,undefined,11.9);
  assert.equal(lap.events.filter(e=>e.t===8).length,1);
  assert.equal(lap.current(8).gear,1);
  assert.deepEqual(lap.shiftLog.map(s=>[s.t,s.gear]),[[12,2]]);
  near(lap.fraction(12),.25);
});

test('an ordinary unsealed cancellation can be rebooked for the original bar; repeated input and wrong direction are ignored', () => {
  const lap=new Lap();
  lap.schedule(4,undefined,4);
  assert(!lap.request(-1,4));
  assert(lap.request(1,4));
  assert(!lap.request(1,4.01));
  assert(lap.request(-1,4.02));
  assert(lap.request(1,4.03));
  assert.equal(lap.queue.time,8);
  lap.schedule(8,undefined,7.9);
  assert(!lap.request(-1,8.02,false,()=>assert.fail(),7.98));
  assert.equal(lap.current(8.02).gear,2);
});

test('pause and repeated resume preserve distance and restore one assisted booking on a playable new downbeat', () => {
  const lap=new Lap();
  lap.schedule(4,undefined,4);
  lap.request(1,4,true);
  lap.schedule(6.6,undefined,6.5);
  lap.pause(6.5);
  assert.equal(lap.progress,.203125);
  const previousScore=lap.summary().total;
  lap.resume(20);
  lap.schedule(21.2,undefined,21);
  lap.advance(21);
  near(lap.progress,.203125);
  lap.pause(21.1);
  lap.resume(30);
  lap.schedule(34,undefined,33.95);
  assert.deepEqual(lap.events.filter(e=>e.run===2&&e.resumeBeat).map(e=>e.beat),[1,2,3,4]);
  near(lap.fraction(33.99),.203125);
  near(lap.fraction(34),.203125);
  assert.equal(lap.summary().total,previousScore);
  const apply=lap.queue.time;
  lap.schedule(apply,undefined,apply-.1);
  near(lap.fraction(apply),.25);
  assert.equal(lap.shiftLog.length,1);
  assert.equal(lap.shiftLog[0].help,true);
});

test('pause before first audible click, interrupted open scoring window, and stale prequeued award all restore cleanly', () => {
  const l=new Lap(1);
  l.schedule(1.05,undefined,.98);
  l.pause(.98);
  l.resume(5);
  l.schedule(5.05,undefined,4.99);
  l.pause(4.99);
  l.resume(10);
  l.schedule(18.05,undefined,17.99);
  const e=l.current(18);
  assert.equal(e.phaseBeat,4);
  l.pause(18.03);
  assert.equal(l.phaseBeat,4);
  assert.equal(l.summary().total,0);
  l.resume(30);
  l.schedule(34.1,undefined,33.99);
  assert.equal(l.tap(34),'on');
  assert.equal(l.summary().total,1);
  const p=new Lap(0,{practice:true});
  p.schedule(3.6,undefined,3.45);
  for(const time of [2,2.5,3,3.455]) p.tap(time);
  assert.equal(p.boosts,1);
  p.pause(3.47);
  assert.equal(p.boosts,0);
  assert.equal(p.summary().on,3);
});

test('pause after the final evaluated beat keeps the denominator and crosses the finish continuously', () => {
  const lap=new Lap(0,{practice:true});
  lap.schedule(2.1,undefined,1.99);
  lap.request(-1,2);
  lap.schedule(9.4,undefined,9.25);
  lap.tap(9.25);
  lap.pause(9.4);
  const pos=lap.progress, count=lap.summary().total;
  lap.resume(20);
  lap.schedule(24,undefined,23);
  assert.equal(lap.finished,true);
  assert(lap.end>23 && lap.end<23.75);
  near(lap.fraction(23),pos);
  near(lap.fraction(lap.end),1);
  assert.equal(lap.summary().total,count);
});

test('an in-window physical tap delayed by renderer dispatch replaces one provisional miss', () => {
  const lap = new Lap(0,{practice:true});
  lap.schedule(2.81,undefined,2.55);
  lap.tap(2.0);
  lap.advance(2.77);
  assert.equal(lap.summary().miss,1);
  assert.equal(lap.tap(2.51,2.79),'on');
  assert.equal(lap.tap(2.51,2.8),'duplicate');
  lap.schedule(3.75,undefined,3.4);
  lap.tap(3.0);
  lap.tap(3.5);
  assert.equal(lap.summary().on,4);
  assert.equal(lap.summary().miss,0);
  assert.equal(lap.summary().boosts,1);
});
