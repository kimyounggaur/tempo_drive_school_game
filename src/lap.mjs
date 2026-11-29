'use strict';

const G = [null, { name: '아다지오', bpm: 60 }, { name: '안단테', bpm: 80 }, { name: '알레그로', bpm: 120 }];
const COURSE = Object.freeze([1, 2, 3, 2]);
const SECT = Object.freeze([0, .25, .50, .75, 1]);
const PRACTICE_COURSE = Object.freeze(COURSE.slice(2));
const PRACTICE_SECT = Object.freeze(SECT.slice(2));
const BEATS_PER_BAR = 4;
const MIN_SECTION_BEATS = 8;
const TIME_EPSILON = 1e-8;

class Lap {
  constructor(start = 0, { practice = false } = {}) {
    this.practice = practice;
    this.course = practice ? PRACTICE_COURSE : COURSE;
    this.sectors = practice ? PRACTICE_SECT : SECT;
    this.start = this.next = start;
    this.index = this.phase = this.phaseBeat = 0;
    this.gear = this.course[0];
    this.gateIndex = MIN_SECTION_BEATS;
    this.queue = this.resumeQueue = null;
    this.events = [];
    this.scored = [];
    this.shiftLog = [];
    this.settledCount = 0;
    this.streak = this.boosts = this.help = 0;
    this.boostEvent = null;
    this.boostUsed = this.paused = this.finished = false;
    this.end = null;
    this.progress = this.sectors[0];
    this.lastTime = start;
    this.motion = [];
    this.aim(start, this.sectors[1], start + MIN_SECTION_BEATS * 60 / G[this.gear].bpm);
    this.run = this.resumeLeft = 0;
    this.runBase = { index: 0, phase: 0, phaseBeat: 0 };
    this.feedback = '첫 4박은 적응';
  }

  // A click can be queued in the audio device before its beat reaches the HUD.
  pendingShift(t) {
    return this.shiftLog.find(shift => shift.time > t + TIME_EPSILON) || this.queue;
  }

  reserve(gear, help, earliest) {
    const dt = 60 / G[this.gear].bpm;
    const firstUnplayed = this.index + Math.max(0, Math.ceil((earliest - this.next - TIME_EPSILON) / dt));
    const index = Math.ceil(Math.max(this.gateIndex, firstUnplayed) / BEATS_PER_BAR) * BEATS_PER_BAR;
    this.queue = { gear, help, index, time: this.next + (index - this.index) * dt };
  }

  request(direction, now, help = false, cancelAt, heardNow = now) {
    if (this.paused || (this.finished && heardNow >= this.end)) return false;
    const pending = this.pendingShift(heardNow);
    const current = this.current(heardNow);
    if (!current || current.run !== this.run) return false;
    if (pending) {
      if (direction !== -Math.sign(pending.gear - current.gear)) return false;
      if (pending.before) {
        // The device cannot take back a click that it has already rendered.
        if (now >= pending.time - TIME_EPSILON) return false;
        cancelAt?.(pending.time);
        this.truncateAfter(pending.time - TIME_EPSILON);
        Object.assign(this, pending.before);
        this.finished = false;
        this.end = null;
        this.deferGate(heardNow, pending.time);
      }
      this.queue = null;
      this.feedback = '변속 예약 취소';
      return true;
    }
    const wanted = this.course[current.phase + 1];
    if (current.resumeBeat || current.phaseBeat < BEATS_PER_BAR || wanted !== current.gear + direction) {
      this.feedback = '안내에 맞춰 변속하세요';
      return false;
    }
    this.reserve(wanted, help, now);
    this.feedback = '변속 예약';
    return true;
  }

  // Each line describes a drive from an audible clock instant to a course gate.
  // A late booking changes the slope only from the decision onward.
  aim(t, goal, arrival) {
    const from = this.fraction(t);
    while (this.motion.length && this.motion[this.motion.length - 1].t >= t) this.motion.pop();
    this.motion.push({ t, from, goal, arrival });
  }

  deferGate(heardNow, boundary) {
    const dt = 60 / G[this.gear].bpm;
    const phaseStart = this.shiftLog[this.shiftLog.length - 1]?.t ?? this.start;
    const at = Math.max(phaseStart, Math.min(heardNow, boundary));
    this.gateIndex += BEATS_PER_BAR;
    this.aim(at, this.sectors[this.phase + 1], boundary + BEATS_PER_BAR * dt);
  }

  schedule(horizon, callback, heardNow = this.lastTime) {
    if (this.paused) return;
    while (!this.finished && this.next <= horizon + TIME_EPSILON) {
      const t = this.next, i = this.index;
      const shift = this.queue?.index === i;
      if (shift) {
        const { next, index, phase, phaseBeat, gear, gateIndex, resumeLeft } = this;
        const before = { next, index, phase, phaseBeat, gear, gateIndex, resumeLeft };
        this.shiftLog.push({ ...this.queue, t, before });
        if (this.queue.help) this.help++;
        this.queue = null;
        this.phase++;
        this.phaseBeat = 0;
        this.gear = this.course[this.phase];
        this.gateIndex = i + MIN_SECTION_BEATS;
        this.aim(t, this.sectors[this.phase + 1], t + MIN_SECTION_BEATS * 60 / G[this.gear].bpm);
      } else if (i === this.gateIndex) {
        if (this.phase === this.course.length - 1) {
          this.finished = true;
          this.end = this.finishAfter ?? t;
          break;
        }
        this.deferGate(heardNow, t);
      }
      const dt = 60 / G[this.gear].bpm;
      const resumeBeat = this.resumeLeft > 0;
      const event = {
        i, t, dt, gear: this.gear, phase: this.phase, phaseBeat: this.phaseBeat,
        beat: i % BEATS_PER_BAR + 1, run: this.run, shift, resumeBeat,
        adapt: resumeBeat || this.phaseBeat < BEATS_PER_BAR, result: null
      };
      this.events.push(event);
      this.next = t + dt;
      this.index++;
      if (resumeBeat) this.resumeLeft--;
      else this.phaseBeat++;
      callback?.(event);
    }
  }

  // First beat after t, including across gaps caused by a pause.
  after(t) {
    let lo = 0, hi = this.events.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.events[mid].t <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  current(t) {
    return this.events[this.after(t + TIME_EPSILON) - 1] || null;
  }

  settle(t) {
    while (this.settledCount < this.events.length) {
      const e = this.events[this.settledCount];
      if (t <= e.t + e.dt * .24 + TIME_EPSILON) break;
      this.settledCount++;
      if (e.adapt || e.result !== null) continue;
      e.result = 'miss';
      this.scored.push(e);
      this.streak = 0;
      this.feedback = '놓침 · 다음 박에 다시';
    }
  }

  tap(t, receivedAt = t) {
    if (this.paused || (this.finished && t >= this.end)) return 'outside';
    this.settle(t);
    const next = this.after(t);
    const before = this.events[next - 1], after = this.events[next];
    const e = !after || (before && t - before.t <= after.t - t) ? before : after;
    if (!e || e.run !== this.run || Math.abs(t - e.t) > e.dt * .24 + TIME_EPSILON) {
      this.feedback = '박의 범위 밖';
      return 'outside';
    }
    // A trusted event can be queued by the browser while 3D blocks dispatch.
    // Its original input timestamp still decides whether it was inside the beat.
    const delayed = e.result === 'miss' && receivedAt - t > 0 && receivedAt - t <= .65;
    if (e.result !== null && !delayed) return 'duplicate';
    if (e.adapt) {
      e.result = 'practice';
      this.feedback = '적응 박 · 점수 제외';
      return 'practice';
    }
    e.error = t - e.t;
    e.result = Math.abs(e.error) <= e.dt * .12 + TIME_EPSILON ? 'on' : e.error < 0 ? 'early' : 'late';
    this.feedback = { on: '정박!', early: '조금 빨라요', late: '조금 늦어요' }[e.result];
    if (delayed) {
      this.recountStreak();
      return e.result;
    }
    const previous = this.scored[this.scored.length - 1];
    const consecutive = previous?.result === 'on' && previous.phase === e.phase &&
      previous.run === e.run && previous.i === e.i - 1;
    this.streak = e.result === 'on' ? (consecutive ? this.streak + 1 : 1) : 0;
    this.scored.push(e);
    this.awardBoost(e, t);
    return e.result;
  }

  awardBoost(event, timestamp) {
    if (event.gear !== 3 || this.streak < 4 || this.boostUsed) return;
    event.boostAward = this.boostUsed = true;
    event.awardedAt = timestamp;
    this.boostEvent = event;
    this.boosts = 1;
  }

  recountStreak() {
    let previous;
    this.streak = 0;
    for (const event of this.scored) {
      const consecutive = previous?.result === 'on' && previous.phase === event.phase &&
        previous.run === event.run && previous.i === event.i - 1;
      this.streak = event.result === 'on' ? (consecutive ? this.streak + 1 : 1) : 0;
      this.awardBoost(event, event.t + (event.error ?? 0));
      previous = event;
    }
  }

  get boostUntil() {
    const e = this.boostEvent;
    if (!e || e.run !== this.run || this.paused) return -Infinity;
    const exit = this.shiftLog.find(shift => shift.t > e.t && shift.gear !== 3);
    return Math.min(e.awardedAt + 1, exit?.t ?? Infinity);
  }

  fraction(t) {
    const plan = this.motion.findLast(line => line.t <= t);
    if (!plan) return this.sectors[0];
    if (plan.goal === plan.from) return plan.from;
    if (t >= plan.arrival) return plan.goal;
    return plan.from + (plan.goal - plan.from) * (t - plan.t) / (plan.arrival - plan.t);
  }

  advance(t) {
    if (this.paused) return;
    this.lastTime = Math.max(this.lastTime, t);
    this.settle(t);
    this.progress = this.fraction(this.lastTime);
  }

  truncateAfter(t) {
    this.events.length = this.after(t);
    this.scored = this.scored.filter(e => e.t <= t);
    this.settledCount = Math.min(this.settledCount, this.events.length);
    this.shiftLog = this.shiftLog.filter(s => s.t <= t);
    this.help = this.shiftLog.filter(s => s.help).length;
    this.boostUsed = this.scored.some(e => e.boostAward);
    this.boosts = Number(this.boostUsed);
    if (!this.boostUsed) this.boostEvent = null;
  }

  pause(t) {
    if (this.paused || (this.finished && t >= this.end)) return;
    this.advance(t);
    this.resumeQueue = this.pendingShift(t);
    this.truncateAfter(t);
    const e = this.events[this.events.length - 1];
    if (e && e.run === this.run) {
      // An interrupted open scoring window gets another complete attempt after count-in.
      const interrupted = !e.adapt && e.result === null;
      if (interrupted) e.result = 'interrupted';
      this.index = e.i + 1;
      this.phase = e.phase;
      this.phaseBeat = e.phaseBeat + Number(!e.resumeBeat && !interrupted);
    } else {
      Object.assign(this, this.runBase);
    }
    this.gear = this.course[this.phase];
    this.queue = null;
    this.paused = true;
    this.finished = false;
    this.end = null;
    this.streak = 0;
    this.finishAfter = null;
    this.aim(t, this.progress, Infinity);
  }

  resume(t) {
    if (!this.paused) return;
    this.paused = false;
    this.run++;
    this.next = t;
    this.lastTime = t;
    this.index = Math.ceil(this.index / BEATS_PER_BAR) * BEATS_PER_BAR;
    this.runBase = { index: this.index, phase: this.phase, phaseBeat: this.phaseBeat };
    this.resumeLeft = BEATS_PER_BAR;
    const dt = 60 / G[this.gear].bpm;
    const driveStart = t + BEATS_PER_BAR * dt;
    const goal = this.sectors[this.phase + 1];
    const missing = Math.max(0, MIN_SECTION_BEATS - this.phaseBeat);
    let driveBeats = missing;
    if (this.phase < this.course.length - 1) {
      // Four frozen preparation beats cannot carry the car across the gate.
      // Leave a playable bar for the rebooked change if there is distance left.
      const minimum = this.progress < goal - TIME_EPSILON ? Math.max(1, missing) : missing;
      driveBeats = Math.ceil(minimum / BEATS_PER_BAR) * BEATS_PER_BAR;
    }
    this.gateIndex = this.index + BEATS_PER_BAR + driveBeats;
    let arrival = driveStart + driveBeats * dt;
    if (this.phase === this.course.length - 1 && !missing && this.progress < goal) {
      // The last assessed click already sounded. Complete its remaining travel
      // after count-in without scoring it again or adding another click.
      const normalStep = (goal - this.sectors[this.phase]) / MIN_SECTION_BEATS;
      arrival += Math.min(1, (goal - this.progress) / normalStep) * dt;
      this.finishAfter = arrival;
    }
    this.aim(driveStart, goal, arrival);
    this.feedback = '복귀 후 4박 적응';
    if (this.resumeQueue) {
      this.reserve(this.resumeQueue.gear, this.resumeQueue.help, t);
      this.resumeQueue = null;
    }
  }

  summary() {
    const counts = { on: 0, early: 0, late: 0, miss: 0 };
    const recovery = [];
    for (const e of this.scored) {
      counts[e.result]++;
      if (!e.phase) continue;
      const index = e.phase - 1;
      const item = recovery[index] ||= { gear: e.gear, evaluated: 0, firstOn: null };
      item.evaluated++;
      if (e.result === 'on' && item.firstOn === null) item.firstOn = item.evaluated;
    }
    return { ...counts, total: this.scored.length, boosts: this.boosts, help: this.help, recovery };
  }
}

export { Lap, G, COURSE, SECT };
