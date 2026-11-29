import {Lap, G} from './lap.mjs';
import * as scene3D from './scene.mjs';
const {createScene, routeAt, routePoints} = scene3D;

const $ = id => document.getElementById(id);
const legacy = $('legacy');
const old = $('old');
let canvas = $('scene');
const calm = $('calm');
const beatLights = [...$('beats').children];
const tightMenu = matchMedia('(max-width: 800px)');
calm.checked = matchMedia('(prefers-reduced-motion: reduce)').matches;

let lap = null, model = null, mode = '2d';
let active = false, paused = false, pausedAt = 0, preparing = false, generation = 0, practiceRun = false;
let audio = null, useAudio = false, beatMuted = false, effectsMuted = false, previousSoundGear = 1;
let interval = null, frameId = 0, lastDraw = -Infinity, lastAnnounce = '', loadGeneration = 0;
let wantThree = true, mapTransform, engineVoice, engineState, lastGear = 1, lastBeat = -1;
let frameSample = 0, slowFrameScore = 0, economy = false;
const voices = new Map();
const lookahead = .26;
const readyLead = .34;

function label(element, value) {
  const str = String(value);
  if (element.textContent !== str) element.textContent = str;
}
function clock() {
  return useAudio && audio ? audio.currentTime : performance.now() / 1000;
}
function audibleTime(timestamp = performance.now()) {
  const now = performance.now();
  if (!useAudio || !audio) return timestamp / 1000;
  const output = audio.getOutputTimestamp?.();
  if (output && output.performanceTime > 0 && now - output.performanceTime < 350 && now >= output.performanceTime) {
    return Math.min(audio.currentTime + .005, output.contextTime + (timestamp - output.performanceTime) / 1000);
  }
  return audio.currentTime - Math.min(.35, audio.outputLatency || audio.baseLatency || 0) + (timestamp - now) / 1000;
}
function eventClock(event) {
  let time = Number(event?.timeStamp);
  if (time > 1e12) time -= performance.timeOrigin;
  const now = performance.now();
  if (!Number.isFinite(time) || time <= 0 || Math.abs(time - now) > 2000) time = now;
  return audibleTime(time);
}
async function enableAudio() {
  try {
    if (!audio) {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) return false;
      audio = new Audio({latencyHint:'interactive'});
      audio.addEventListener('statechange', () => {
        if (active && !paused && useAudio && audio.state !== 'running') pause();
      });
    }
    if (audio.state !== 'running') {
      let timeout;
      try {
        await Promise.race([audio.resume(), new Promise(resolve => { timeout = setTimeout(resolve, 500); })]);
      } finally { clearTimeout(timeout); }
    }
    return audio.state === 'running';
  } catch { return false; }
}
function tone(channel, at, frequency, lastFrequency, length, level, wave = 'sine') {
  if (!useAudio || audio?.state !== 'running' || (channel === 'beat' ? beatMuted : effectsMuted)) return;
  if (at < audio.currentTime - .075) return;
  const start = Math.max(at, audio.currentTime), end = start + length;
  const source = audio.createOscillator(), gain = audio.createGain();
  source.type = wave;
  source.frequency.setValueAtTime(frequency, start);
  source.frequency.exponentialRampToValueAtTime(lastFrequency, end);
  gain.gain.setValueAtTime(.0001, start);
  gain.gain.exponentialRampToValueAtTime(level, start + .005);
  gain.gain.exponentialRampToValueAtTime(.0001, end);
  source.connect(gain);
  gain.connect(audio.destination);
  voices.set(source, {channel, at});
  source.onended = () => { voices.delete(source); source.disconnect(); gain.disconnect(); };
  source.start(start);
  source.stop(end + .006);
}
function stopVoices(since = -Infinity, channel = null) {
  for (const [source, voice] of voices) {
    if (voice.at < since - 1e-7 || (channel && voice.channel !== channel)) continue;
    try { source.stop(); } catch {}
    voices.delete(source);
  }
}
function scheduleSound(event) {
  const frequency = event.beat === 1 ? 1050 : 730;
  tone('beat', event.t, frequency, frequency, .045, .14);
  if (event.shift) {
    const down = event.gear < previousSoundGear;
    tone('effects', event.t + .05, down ? 160 : 95, down ? 95 : 160, .16, .025, 'triangle');
  }
  previousSoundGear = event.gear;
}
function updateEngine(gear, boost) {
  if (!active || paused || effectsMuted || !useAudio || audio?.state !== 'running') {
    stopEngine();
    return;
  }
  if (!engineVoice) {
    const source = audio.createOscillator();
    const gain = audio.createGain();
    const low = audio.createBiquadFilter();
    low.type = 'lowpass';
    low.frequency.value = 155;
    source.type = 'triangle';
    source.connect(low);
    low.connect(gain);
    gain.connect(audio.destination);
    gain.gain.value = .0001;
    source.start();
    source.onended = () => { source.disconnect(); low.disconnect(); gain.disconnect(); };
    engineVoice = {source, gain};
  }
  const key = gear + ':' + boost;
  if (key === engineState) return;
  engineState = key;
  const at = audio.currentTime;
  engineVoice.source.frequency.setTargetAtTime([0, 46, 59, 84][gear] + (boost ? 17 : 0), at, .08);
  engineVoice.gain.gain.setTargetAtTime(boost ? .015 : .008, at, .04);
}
function stopEngine() {
  if (!engineVoice) return;
  const {source, gain} = engineVoice;
  const at = audio.currentTime;
  gain.gain.cancelScheduledValues(at);
  gain.gain.setTargetAtTime(.0001, at, .008);
  try { source.stop(at + .035); } catch {}
  engineVoice = null;
  engineState = '';
}
function pump() {
  if (active && !paused) lap.schedule(clock()+lookahead, scheduleSound, audibleTime());
}
function stopPump() {
  clearInterval(interval);
  interval = null;
  stopVoices();
  stopEngine();
}
function setupMap() {
  const xs = routePoints.map(p => p[0]), zs = routePoints.map(p => p[2]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
  const scale = Math.min(274/(maxX-minX), 111/(maxZ-minZ));
  mapTransform = p => [160+(p[0]-(maxX+minX)/2)*scale,80+(p[2]-(maxZ+minZ)/2)*scale];
  const d = routePoints.map((point,index) => (index === 0 ? 'M' : 'L')+mapTransform(point).join(',')).join(' ')+' Z';
  $('mapPath').setAttribute('d',d);
  const rail = $('mapEdge');
  if (rail) rail.setAttribute('d',d);
}
function showView(three, message = '') {
  mode = three ? '3d' : '2d';
  canvas.hidden = !three;
  $('map').toggleAttribute('hidden',three);
  label($('roadMode'),three ? '3D 주행' : '2D 주행');
  label($('viewMode'),three ? '2D로 주행' : '3D 다시 시도');
  label($('status'), message);
  $('status').hidden = !message;
  lastDraw = -Infinity;
}
function bufferFrom(id) {
  const embedded = $('asset-'+id);
  if (embedded) {
    const base64 = atob(embedded.textContent);
    const bytes = new Uint8Array(base64.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = base64.charCodeAt(i);
    return bytes.buffer;
  }
  return fetch('assets/'+id+'.glb').then(response => {
    if (!response.ok) throw new Error('Asset '+id+' is unavailable');
    return response.arrayBuffer();
  });
}
function highQuality() {
  const quality = $('quality').value;
  return quality === 'high' || (quality === 'auto' && !matchMedia('(pointer: coarse)').matches && (navigator.hardwareConcurrency ?? 4) >= 8);
}
function replaceCanvas() {
  const next = canvas.cloneNode();
  canvas.replaceWith(next);
  canvas = next;
}
async function loadThree(force = false) {
  const version = ++loadGeneration;
  wantThree = true;
  if (model && !force) {
    showView(true);
    refresh();
    return;
  }
  if (force && model) {
    model.dispose();
    model = null;
    replaceCanvas();
  }
  showView(false,'3D 준비 중');
  label($('viewMode'),'2D로 계속');
  try {
    const [car,track] = await Promise.all([bufferFrom('car'),bufferFrom('track')]);
    if (version !== loadGeneration) return;
    const target = canvas;
    const next = await createScene(target,{car,track,high:highQuality(),onLost:() => {
      if (canvas !== target) return;
      ++loadGeneration;
      const lost = model;
      model = null;
      queueMicrotask(() => lost?.dispose());
      replaceCanvas();
      showView(false,'3D 연결이 끊겨 2D로 계속합니다');
      refresh();
    }});
    if (version !== loadGeneration) { next.dispose(); return; }
    model = next;
    economy = false;
    slowFrameScore = 0;
    if (wantThree) showView(true);
    refresh();
  } catch (error) {
    if (version !== loadGeneration) return;
    console.warn('Night GP 3D:',error.message);
    replaceCanvas();
    showView(false,'3D를 불러오지 못했습니다. 2D로 주행할 수 있어요.');
    refresh();
  }
}
function paint(progress, snapshot) {
  if (mode === '3d' && model) {
    try { model.render(progress,snapshot); return; }
    catch (error) {
      console.warn('Night GP render:',error.message);
      model.dispose();
      model = null;
      replaceCanvas();
      showView(false,'3D를 다시 시도하거나 2D로 계속하세요');
    }
  }
  const [x,y] = mapTransform(routeAt(progress));
  $('mapCar').setAttribute('cx',x);
  $('mapCar').setAttribute('cy',y);
}
function showResult() {
  const s = lap.summary();
  const firstText = number => number ? number === 1 ? '첫 평가 박' : number === 2 ? '두 번째 평가 박' : number+'번째 평가 박' : '정박 기록 없음';
  const rows = lap.course.slice(1).map((gear,i) => {
    return '<tr><th scope="row">'+lap.course[i]+' → '+gear+'단</th><td>'+G[gear].name+' · '+G[gear].bpm+' BPM</td><td>'+firstText(s.recovery[i]?.firstOn)+'</td></tr>';
  }).join('');
  const recovery = s.recovery[lap.course.length-2]?.firstOn;
  const tendency = s.early > s.late ? '조금 빠른 입력이 더 많았어요.' : s.late > s.early ? '조금 늦은 입력이 더 많았어요.' : '';
  const result = $('result');
  result.innerHTML = '<h2>'+(practiceRun ? '감속 연습 완료' : '한 바퀴 완주')+'</h2><p class="result-lead">감속 후 첫 정박 · '+firstText(recovery)+'</p>'+
    '<div class="result-actions"><button id="practice" type="button">감속 구간 다시 연습</button><button id="again" type="button">한 바퀴 다시</button></div>'+
    '<p>정박 <strong>'+s.on+' / '+s.total+'박</strong> · 빠름 '+s.early+' · 늦음 '+s.late+' · 놓침 '+s.miss+'</p>'+
    (tendency ? '<p>'+tendency+'</p>' : '')+
    '<table><caption>변속 후 첫 정박</caption><thead><tr><th scope="col">변속</th><th scope="col">새 빠르기</th><th scope="col">첫 정박</th></tr></thead><tbody>'+rows+'</tbody></table><p>리듬 부스트 '+s.boosts+'회 · 도움받은 변속 '+s.help+'회</p>';
  $('practice').onclick = () => start(true);
  $('again').onclick = () => start();
  result.hidden = false;
  result.setAttribute('tabindex','-1');
  result.focus({preventScroll:true});
}
function refresh(frameTime = performance.now(), force = true) {
  const time = paused ? pausedAt : audibleTime();
  if (active && !paused) lap.advance(time);
  const e = lap?.current(time);
  const live = e && e.run === lap.run;
  const gear = e?.gear ?? lap?.course[0] ?? 1;
  const pending = lap?.pendingShift(time);
  const done = Boolean(lap?.finished && time >= lap.end);
  const next = live && lap.course[e.phase+1];
  const suggest = next && !e.resumeBeat && e.phaseBeat >= 4;
  const boost = Boolean(active && !paused && gear === 3 && time < lap.boostUntil);
  const canDrive = active && !paused && !done;
  const adapt = !live || e.adapt;
  label($('gear'),gear+'단');
  label($('gearName'),G[gear].name);
  label($('bpm'),G[gear].bpm);
  const shiftBar = pending ? Math.floor(pending.index/4)+1 : 0;
  const currentBar = live ? Math.floor(e.i/4)+1 : 0;
  const shiftWhen = shiftBar === currentBar+1 ? '다음 마디 첫 박' : shiftBar+'마디 첫 박';
  label($('next'), pending && !paused ? shiftWhen+' · '+pending.gear+'단 '+G[pending.gear].name+' '+G[pending.gear].bpm+' BPM' : '');
  $('next').hidden = !pending || paused;
  label($('boxTitle'),paused ? '일시정지' : '첫 바퀴');
  label($('boxText'),paused ? '재개하면 현재 빠르기로 네 박을 다시 들어요.' : '기어를 바꾸고, 새 빠르기에 맞춰 박을 눌러요.');
  if ($('start2d')) $('start2d').hidden = paused || mode === '3d';
  let shortStatus = '준비';
  let hint = '첫 4박을 듣고 박에 맞춰 누르세요.';
  if (preparing) shortStatus = '준비 중';
  else if (done) shortStatus = '완주';
  else if (paused) { shortStatus = '일시정지'; hint = '재개하면 현재 기어로 4박을 다시 들어요.'; }
  else if (active && adapt) shortStatus = '적응 '+(live ? e.beat+'/4' : '4박');
  else if (active) {
    shortStatus = '평가';
    if (suggest && !pending) hint = next+'단 '+G[next].name+'로 '+(next>gear?'올려':'내려')+' 보세요.';
    else if (pending) hint = shiftBar+'마디에 적용 · 반대 기어로 취소';
    else hint = '박을 맞춰 보세요.';
  }
  label($('phase'),shortStatus);
  label($('hint'),hint);
  const announcement = canDrive ? adapt ? '적응, 점수 제외' : '평가 시작' : shortStatus;
  if (lastAnnounce !== announcement) {
    lastAnnounce = announcement;
    label($('announce'),announcement);
  }
  $('beats').dataset.adapt = String(adapt);
  beatLights.forEach((node,index) => {
    const current = Boolean(canDrive && live && index+1 === e.beat);
    node.classList.toggle('active',current);
    if (current && !node.hasAttribute('aria-current')) node.setAttribute('aria-current','true');
    if (!current && node.hasAttribute('aria-current')) node.removeAttribute('aria-current');
  });
  if (force || (done && active) || (!economy && highQuality()) || frameTime-lastDraw >= 30) {
    $('progress').value = lap?.progress ?? 0;
    paint(lap?.progress ?? 0,{calm:calm.checked,boost,beat:canDrive && live ? e.beat : 0,gear,
      shift:Boolean(live && e.shift && time-e.t < .22),countdown:Boolean(canDrive && live && e.phase === 0 && e.adapt && !e.resumeBeat && !practiceRun),time,
      moving:canDrive && live, wheelPosition:lap?.progress ?? 0});
    lastDraw = frameTime;
  }
  if (e?.i !== lastBeat || gear !== lastGear || force) {
    lastBeat = e?.i;
    lastGear = gear;
    updateEngine(gear,boost);
  }
  if (engineState && engineState !== gear+':'+boost) updateEngine(gear,boost);
  label($('feedback'), paused ? '일시정지' : (lap?.feedback || '준비'));
  const score = lap?.summary();
  label($('score'),'정박 '+(score?.on ?? 0)+' / '+(score?.total ?? 0));
  label($('boost'), boost ? '리듬 부스트' : '');
  $('boost').hidden = !boost;
  for (const id of ['tap','up','down']) $(id).disabled = !canDrive;
  $('help').disabled = !canDrive || !suggest || Boolean(pending);
  $('start').disabled = preparing;
  $('pause').disabled = !active || paused || preparing || done;
  $('resume').disabled = preparing || !paused;
  $('retry').disabled = preparing || !lap;
  $('box').hidden = (active && !paused) || done;
  $('darken').hidden = $('box').hidden && !done;
  $('start').hidden = paused;
  $('resume').hidden = !paused;
  if (done && active) {
    active = false;
    stopPump();
    showResult();
  }
}
function animate(ts) {
  frameId = 0;
  if (!active || paused) return;
  if (mode === '3d' && frameSample && !economy) {
    const gap = ts - frameSample;
    slowFrameScore = Math.max(0, slowFrameScore + (gap > 38 ? 2 : -1));
    if (slowFrameScore >= 18) {
      model?.setReducedQuality?.(true);
      economy = true;
    }
  }
  frameSample = ts;
  pump();
  refresh(ts,false);
  if (active && !paused) frameId = requestAnimationFrame(animate);
}
function beginPump() {
  clearInterval(interval);
  frameSample = 0;
  slowFrameScore = 0;
  interval = setInterval(pump,25);
  pump();
  if (!frameId) frameId = requestAnimationFrame(animate);
}
async function start(practice = false) {
  if (preparing) return;
  const version = ++generation;
  stopPump();
  cancelAnimationFrame(frameId);
  frameId = 0;
  active = paused = false;
  preparing = true;
  legacy.open = $('settings').open = false;
  $('result').hidden = true;
  lap = null;
  practiceRun = practice;
  previousSoundGear = practice ? 3 : 1;
  refresh();
  const soundReady = await enableAudio();
  if (version !== generation) return;
  useAudio = soundReady;
  lap = new Lap(clock()+readyLead,{practice});
  active = true;
  preparing = false;
  if (document.hidden) { pause(); return; }
  beginPump();
  refresh();
  $('tap').focus({preventScroll:true});
}
function pause() {
  if (!active || paused) return;
  pausedAt = audibleTime();
  if (lap.finished && pausedAt >= lap.end) { refresh(); return; }
  lap.pause(pausedAt);
  paused = true;
  stopPump();
  cancelAnimationFrame(frameId);
  frameId = 0;
  refresh();
  if (!legacy.open && !$('settings').open) $('resume').focus({preventScroll:true});
}
async function resume() {
  if (!paused || preparing) return;
  legacy.open = $('settings').open = false;
  const version = ++generation;
  preparing = true;
  const soundReady = await enableAudio();
  if (version !== generation) return;
  preparing = false;
  if (document.hidden) { refresh(); return; }
  if (useAudio && !soundReady) {
    label($('feedback'),'소리를 다시 열 수 없어요. 재개를 다시 눌러 주세요.');
    return;
  }
  lap.resume(clock()+readyLead);
  paused = false;
  beginPump();
  refresh();
  $('tap').focus({preventScroll:true});
}
function gear(dir, help = false) {
  if (!active || paused) return;
  pump();
  lap.request(dir,clock(),help,stopVoices,audibleTime());
  pump();
  refresh(performance.now(),false);
}
function hit(event) {
  if (!active || paused) return;
  const time = eventClock(event);
  lap.schedule(Math.max(clock()+lookahead,time+.242),scheduleSound,audibleTime());
  const previous = lap.boosts;
  lap.tap(time,audibleTime());
  if (lap.boosts > previous && lap.boostUntil > audibleTime()) tone('effects',clock(),105,195,.43,.032,'triangle');
  refresh(performance.now(),false);
}
function bindPress(id, action) {
  const button = $(id);
  let pointer = null;
  button.addEventListener('pointerdown',event => {
    if (event.button !== 0 || pointer !== null || button.disabled) return;
    pointer = event.pointerId;
    try { button.setPointerCapture(pointer); } catch {}
    event.preventDefault();
    action(event);
  });
  for (const type of ['pointerup','pointercancel','lostpointercapture']) {
    button.addEventListener(type,event => { if (pointer === event.pointerId) pointer = null; });
  }
  button.addEventListener('click',event => { if (!event.detail && !event.pointerType) action(event); });
}
$('start').onclick = () => start();
$('retry').onclick = () => start();
$('pause').onclick = pause;
$('resume').onclick = resume;
bindPress('up',() => gear(1));
bindPress('down',() => gear(-1));
bindPress('tap',hit);
$('help').onclick = () => {
  const e = lap?.current(audibleTime());
  if (e && lap.course[e.phase+1]) gear(lap.course[e.phase+1]-e.gear,true);
};
$('mute').onchange = () => {
  beatMuted = $('mute').checked;
  if (beatMuted) stopVoices(-Infinity,'beat');
};
$('effects').onchange = () => {
  effectsMuted = $('effects').checked;
  if (effectsMuted) { stopVoices(-Infinity,'effects'); stopEngine(); }
  refresh();
};
$('viewMode').onclick = () => {
  if (wantThree && (mode === '3d' || $('status').textContent === '3D 준비 중')) {
    wantThree = false;
    showView(false);
    refresh();
  } else loadThree();
};
$('quality').onchange = () => {
  if (mode === '3d') {
    pause();
    loadThree(true);
  }
};
calm.onchange = () => refresh();
const twoD = $('start2d');
$('closeSettings').onclick = () => { $('settings').open = false; $('settings').querySelector('summary').focus(); };
$('closeLegacy').onclick = () => { legacy.open = false; legacy.querySelector('summary').focus(); };
if (twoD) twoD.onclick = () => { wantThree = false; showView(false); start(); };
window.addEventListener('keydown',event => {
  if (!active || paused || event.altKey || event.ctrlKey || event.metaKey || event.target.closest?.('input,select,textarea,summary,#settings,#legacy,[contenteditable="true"]')) return;
  if (event.code === 'Space' && event.target.closest?.('button') && event.target.id !== 'tap') return;
  if (!['Space','ArrowUp','ArrowDown'].includes(event.code)) return;
  event.preventDefault();
  if (event.repeat) return;
  if (event.code === 'Space') hit(event);
  else gear(event.code === 'ArrowUp' ? 1 : -1);
});
document.addEventListener('visibilitychange',() => { if (document.hidden) pause(); });
window.addEventListener('pagehide',pause);
window.addEventListener('resize',() => refresh());
$('settings').addEventListener('toggle',() => { if ($('settings').open && tightMenu.matches) pause(); });
legacy.addEventListener('toggle',() => {
  if (legacy.open) {
    $('settings').open = false;
    pause();
    if (!old.srcdoc) {
      const original = new TextDecoder().decode(Uint8Array.from(atob($('asset-legacy').textContent),c=>c.charCodeAt(0)));
      const bridge = "window.addEventListener('message',e=>{if(e.source===parent&&e.data==='pause-tempo-lesson'&&RUN)abortRun()});";
      old.srcdoc = original + '<script>' + bridge + '<' + '/script>';
    }
  } else if (old.srcdoc) old.contentWindow.postMessage('pause-tempo-lesson','*');
});
document.addEventListener('keydown',event => {
  if (event.key === 'Escape' && $('settings').open) {
    $('settings').open = false;
    $('settings').querySelector('summary')?.focus();
  }
});
window.__tempo = {get lap(){return lap;},get mode(){return mode;},get renderer(){return model;},clock:audibleTime};
const garage = $('garageView');
if (garage) {
  const garageCanvas = $('garageCanvas');
  let preview = null, animation = 0, opening = 0;
  function garageFrame(stamp) {
    if (!garage.open || !preview) return;
    preview.render(stamp/1000);
    if (!calm.checked) animation = requestAnimationFrame(garageFrame);
  }
  $('garage').onclick = async () => {
    pause();
    $('settings').open = false;
    garage.showModal();
    const token = ++opening;
    label($('garageStatus'),'차량을 준비하고 있어요.');
    try {
      let car;
      if ($('asset-car')) car = await bufferFrom('car');
      else {
        const response = await fetch('assets/car-garage.glb');
        if (!response.ok) throw new Error('GT 07 차고 파일을 열 수 없습니다');
        car = await response.arrayBuffer();
      }
      if (token !== opening || !garage.open) return;
      const next = await scene3D.createGarage(garageCanvas,{car,onLost:() => {
        cancelAnimationFrame(animation);
        label($('garageStatus'),'3D 연결이 끊겼습니다.');
      }});
      if (token !== opening || !garage.open) { next.dispose(); return; }
      preview = next;
      label($('garageStatus'),'');
      animation = requestAnimationFrame(garageFrame);
    } catch {
      if (token === opening) label($('garageStatus'),'차량을 불러오지 못했습니다.');
    }
  };
  $('closeGarage').onclick = () => garage.close();
  garage.addEventListener('close',() => {
    opening++;
    cancelAnimationFrame(animation);
    preview?.dispose();
    preview = null;
    $('settings').querySelector('summary').focus();
  });
  window.addEventListener('resize',() => {
    if (garage.open && calm.checked) preview?.render(performance.now()/1000);
  });
}
setupMap();
showView(false,'3D 준비 중');
refresh();
requestAnimationFrame(() => setTimeout(() => { if (wantThree) loadThree(); },0));
