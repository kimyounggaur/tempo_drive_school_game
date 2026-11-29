"""Exercise the public controls of the offline Night GP build in Chromium.

Example: python tests/browser_lap.py dist/Night_GP_offline.html --output /tmp/tempo-qa
Optionally pass --chromium /path/to/chromium for a system browser.
Requires Python Playwright and Pillow. Install them and a Playwright Chromium build first.
"""
import argparse
import hashlib
import io
import json
import math
import os
import time
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright


# Measure scheduled oscillators and sample their output without replacing the audio clock.
PROBE = """
(() => {
  const qa = window.tempoProbe = { oscillators: [], inputs: [], timings: [], peak: 0, nonSilent: 0 };
  const waveforms = new WeakMap();
  const frequencies = new WeakMap();
  const setValue = AudioParam.prototype.setValueAtTime;
  AudioParam.prototype.setValueAtTime = function(value, stamp) {
    frequencies.set(this, value);
    return setValue.call(this, value, stamp);
  };
  const start = OscillatorNode.prototype.start;
  OscillatorNode.prototype.start = function(t) {
    qa.oscillators.push({ t, frequency: frequencies.get(this.frequency) ?? this.frequency.value });
    return start.apply(this, arguments);
  };
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function(target, ...options) {
    if (target === this.context.destination) {
      let analyser = waveforms.get(this.context);
      if (!analyser) {
        analyser = this.context.createAnalyser();
        analyser.fftSize = 1024;
        waveforms.set(this.context, analyser);
        const values = new Float32Array(analyser.fftSize);
        setInterval(() => {
          analyser.getFloatTimeDomainData(values);
          let peak = 0;
          for (const value of values) peak = Math.max(peak, Math.abs(value));
          if (peak > .001) { qa.peak = Math.max(peak, qa.peak); qa.nonSilent++; }
        }, 12);
      }
      connect.call(this, analyser);
    }
    return connect.call(this, target, ...options);
  };
  const record = e => {
    const app = window.__tempo;
    if (!app?.lap) return;
    const t = app.clock(e.timeStamp), now=app.clock();
    qa.timings.push({t, now, event:e.type, key:e.code, pending:app.lap.events.length,
       queueMs:performance.now()-e.timeStamp, feedback:app.lap.feedback});
  };
  addEventListener('pointerdown',e=>{
    if (e.target.closest('#tap')) {qa.inputs.push([e.pointerType,e.isTrusted]);record(e);}
  },true);
  addEventListener('keydown',e=>{
    if(e.code==='Space') {qa.inputs.push(['keyboard', e.isTrusted]);record(e);}
  },true);
})();
"""


def check(report, key, passed, details=None):
    report['checks'][key] = {'pass': bool(passed), 'observation': details}
    print(f"{'PASS' if passed else 'FAIL'}  {key}   {str(details)[:280]}", flush=True)


def grab_image(page, target):
    # A full raster capture does not wait for two identical compositor frames in a moving game.
    screenshot = page.screenshot(timeout=12000)
    target.write_bytes(screenshot)
    with Image.open(io.BytesIO(screenshot)) as img:
        resized=img.convert('RGB').resize((96,64))
        return list(resized.get_flattened_data() if hasattr(resized,'get_flattened_data') else resized.getdata())


def new_race_page(browser, filename, report, simple):
    context = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=1,
                                  is_mobile=True, has_touch=True, offline=True)
    page = context.new_page()
    page.set_default_timeout(8000)
    page.add_init_script(PROBE)
    if simple:
        page.add_init_script("""const originalGet=HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext=function(type,...opts) {
            return type.includes('webgl') ? null : originalGet.call(this,type,...opts);
        };""")
    page.on('pageerror', lambda e: report['errors'].append(str(e)))
    page.on('request', lambda r: report['external_requests'].append(r.url)
            if r.url.startswith(('http://', 'https://')) else None)
    page.goto(filename.resolve().as_uri(), wait_until='load')
    expected = "__tempo.mode==='2d'" if simple else "__tempo.mode==='3d' && __tempo.renderer"
    page.wait_for_function("window.__tempo && ("+expected+")",timeout=25000)
    return page


def loss(page):
    page.evaluate("""() => {
        const canvas = document.querySelector('#scene');
        canvas.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext();
    }""")
    page.wait_for_function("__tempo.mode === '2d'",polling=12)


def play(page, output, report, mode, text_summary):
    legacy = mode == 'baseline'
    crash = mode == 'context-loss'
    simple = mode == 'map'
    if simple:
        page.locator('#start2d').click()
        check(report,'SVG-only offline mode',page.locator('#map').is_visible() and
              not page.locator('#scene').is_visible() and page.evaluate(
                  "document.querySelector('#mapPath').getAttribute('d').length>300"))
    else:
        first_pixels = grab_image(page, output / f'{mode}-grid.png')
        check(report, mode + ': grid renders', len(set(first_pixels)) > 40, len(set(first_pixels)))
        page.locator('#start').tap()
    page.wait_for_function("__tempo.lap && __tempo.lap.progress > .002", timeout=10000)
    page.evaluate("window.raceUnderTest = __tempo.lap")
    if not simple:
        last_pixels = grab_image(page, output / f'{mode}-moving.png')
        changed = sum(max(abs(a-b) for a,b in zip(first, second))>8
                      for first, second in zip(first_pixels,last_pixels))
        check(report, mode + ': moving 3D frames', changed > 75, changed)
    page.locator('#tap').focus()
    target = page.locator('#tap').bounding_box()
    # Calibrate an external monotonic clock against the game's audible time. Schedule real
    # controls from this clock so a slow DOM inspection cannot skip an intended beat.
    def estimate_epoch():
        readings=[]
        for _ in range(3):
            before=time.monotonic()
            elapsed=page.evaluate("__tempo.clock()-__tempo.lap.start")
            after=time.monotonic()
            readings.append((after-before,(before+after)/2-elapsed))
        return min(readings)[1]

    epoch=estimate_epoch()
    tapped=set()
    timeline=[]
    for phase,(start,dt) in enumerate([(0,1),(8,.75),(14,.5),(18,.75)]):
        for i in range(8):
            timeline.append((start+i*dt,'tap',8*phase+i))
        if phase < 3:
            timeline.append((start+4*dt+.19,'shift',phase))
    page.evaluate("""window.sampledDrive=[];
        window.sampleTimer=setInterval(()=>{
            const l=__tempo.lap;sampledDrive.push([__tempo.clock()-l.start,l.progress]);
        },60);""")
    for offset,kind,value in sorted(timeline):
        deadline=epoch+offset
        if time.monotonic()-deadline>.225 and offset <4:
            continue  # The visual QA captures can overlap initial, unscored adaptation beats.
        time.sleep(max(0,deadline-time.monotonic()))
        if kind=='tap':
            if value%2: page.touchscreen.tap(target['x']+target['width']/2,target['y']+target['height']/2)
            else: page.keyboard.press('Space')
            tapped.add(value)
        else:
            # Keyboard shifts retain focus on the tap control and avoid actionability
            # retries against a moving GPU frame. The hands scenario covers touch shifts.
            page.keyboard.press('ArrowDown' if value==2 else 'ArrowUp')
            if crash and value==0:
                page.evaluate('window.shiftUnderTest = __tempo.lap.pendingShift(__tempo.clock())?.index')
                before_loss=page.evaluate("({id:shiftUnderTest,t:__tempo.clock()-__tempo.lap.start,p:__tempo.lap.progress})")
                loss(page)
                after_loss=page.evaluate("({q:__tempo.lap.pendingShift(__tempo.clock())?.index,t:__tempo.clock()-__tempo.lap.start,p:__tempo.lap.progress,svg:getComputedStyle(document.querySelector('#map')).display,canvas:getComputedStyle(document.querySelector('#scene')).display,mapPoints:document.querySelector('#mapPath').getAttribute('d').length})")
                check(report,'actual SVG shown after loss',after_loss['svg']!='none' and after_loss['canvas']=='none' and after_loss['mapPoints']>300,after_loss)
                check(report,'context loss preserves lap, pending shift and active controls',page.evaluate(
                    """()=> __tempo.lap===window.raceUnderTest && window.shiftUnderTest===8 &&
                        __tempo.lap.pendingShift(__tempo.clock())?.index===window.shiftUnderTest &&
                        !document.querySelector('#tap').disabled"""),[before_loss,after_loss])
            if crash and value == 0:
                epoch=estimate_epoch()
    samples=page.evaluate("clearInterval(sampleTimer); sampledDrive")
    page.locator('#result').wait_for(state='visible')
    result = page.evaluate("""() => { const l=__tempo.lap;
        return { summary:l.summary(), shifts:l.shiftLog.map(s=>[s.gear, s.t-l.start]),
                 total:l.end-l.start, progress:l.progress, events:l.events.map(e=>[e.t,e.gear,e.adapt]),
                 text:document.querySelector('#result').innerText, audio:tempoProbe};
    }""")
    summary = result['summary']
    prefix = mode + ': '
    check(report,prefix+'bar shifts and duration',
          len(result['shifts'])==3 and all(g==expected and abs(t-stamp)<1e-5
              for (g,t),(expected,stamp) in zip(result['shifts'],[(2,8),(3,14),(2,18)]))
          and math.isclose(result['total'],24,abs_tol=.00001),
          result['shifts'])
    check(report,prefix+'16 judged beats',summary['total']==16 and sum(e[2] for e in result['events'])==16)
    check(report,prefix+'16 on-time, boost once',summary['on']==16 and summary['boosts']==1,summary)
    check(report,prefix+'finish progress',result['progress']==1,result['progress'])
    check(report,prefix+'position is monotonic',
          all(b[1]+1e-7>=a[1] for a,b in zip(samples,samples[1:])),len(samples))
    if not legacy:
        report['renderer_stats']=page.evaluate("__tempo.renderer?.stats||null")
        report['graphics_setting']=page.locator('#quality').input_value()
        # Interior intervals exclude shifting boundaries and the responsive UI's rounding.
        def slope(start,end):
            # Regress all observations in a stable interval. A single slow render at
            # either endpoint would bias a two-point visual-speed estimate.

            valid=[p for p in samples if start<=p[0]<=end]
            avg_t=sum(t for t,p in valid)/len(valid)
            avg_p=sum(p for t,p in valid)/len(valid)
            return sum((t-avg_t)*(p-avg_p) for t,p in valid)/sum((t-avg_t)**2 for t,p in valid)
        ratio=slope(19,23)/slope(15,17.8)
        check(report,prefix+'deceleration speed ratio',abs(ratio-2/3)<.10,ratio)
    audio=result['audio']
    diagnostics=[]
    events=result['events']
    for e in audio['timings']:
        idx=min(range(len(events)),key=lambda i:abs(e['t']-events[i][0]))
        diagnostics.append([idx, e['event'], round((e['t']-events[idx][0])*1000,1),round(e['queueMs'],1),e['feedback']])
    report['input_log']=diagnostics
    report['tapped_indices']=sorted(tapped)
    types={t:sum(1 for kind,trusted in audio['inputs'] if t==kind and trusted) for t in ['touch','keyboard']}
    check(report,prefix+'trusted touch and keyboard',min(types.values())>4,types)
    check(report,prefix+'sampled audio output',audio['peak']>.015 and audio['nonSilent']>=6,audio['peak'])
    report['scheduled_audio']=audio['oscillators']
    report['beat_offsets_seconds']=[e[0]-result['events'][0][0] for e in result['events']]
    clicks=[tone for tone in audio['oscillators'] if round(tone['frequency']) in (730,1050)]
    if len(clicks)==32:
        durations=[b['t']-a['t'] for a,b in zip(clicks,clicks[1:])]
        deviations=[abs(t-(60/{1:60,2:80,3:120}[result['events'][i][1]]))
                    for i,t in enumerate(durations)]
        check(report,prefix+'32 scheduled beat clicks and BPM transitions',max(deviations)<.025,
              {'count':len(clicks),'max_interval_error_ms':round(max(deviations)*1000,2)})
    else:
        check(report,prefix+'32 scheduled beat clicks and BPM transitions',False,
              {'count':len(clicks),'frequencies':sorted(set(round(x['frequency']) for x in audio['oscillators']))})
    text_summary[mode]=result['text']
    return result


def verify_practice(page,report):
    page.locator('#practice').click()
    page.wait_for_function("__tempo.lap!==window.raceUnderTest && __tempo.lap.events.length>0")
    ss=page.evaluate("""()=>[__tempo.lap.events[0].gear,__tempo.lap.scored.length,__tempo.lap.boosts]""")
    check(report,'deceleration practice starts clean in third gear',ss==[3,0,0],ss)
    page.wait_for_function("""()=> {const e=__tempo.lap.current(__tempo.clock());return e && e.phaseBeat>=4;}""")
    page.locator('#down').tap()
    page.wait_for_function("__tempo.lap.current(__tempo.clock())?.gear===2")
    page.wait_for_function("""()=>{const l=__tempo.lap,e=l.current(__tempo.clock());return e && e.gear===2 && e.phaseBeat>=4}""")
    # Deliberately omit the first judged beat and tap exactly once on the following beat.
    wait=page.evaluate("""()=> {const l=__tempo.lap,n=__tempo.clock(),e=l.current(n);return e.t+e.dt-n;}""")
    box=page.locator('#tap').bounding_box()
    time.sleep(max(0,wait-.008))
    page.touchscreen.tap(box['x']+box['width']/2,box['y']+box['height']/2)
    page.locator('#result').wait_for(state='visible',timeout=8500)
    summary=page.evaluate('__tempo.lap.summary()')
    check(report,'practice results count after adaptation',summary['recovery'][-1]['firstOn']==2,summary)
    race_again = page.locator('#result button').filter(has_text='한 바퀴')
    if race_again.count():
        race_again.first.click()
    else:
        page.locator('#settings summary').click()
        page.locator('#retry').click()
    page.wait_for_function('__tempo.lap.events.length>0 && __tempo.lap.events[0].gear===1')
    check(report,'full retry clears score and help',page.evaluate('__tempo.lap.scored.length===0 && __tempo.lap.help===0'))
    page.locator('#pause').click()
    page.wait_for_timeout(100)
    a=page.evaluate('__tempo.lap.progress')
    page.wait_for_timeout(400)
    check(report,'paused position is frozen',page.evaluate('__tempo.lap.progress')==a and page.locator('#tap').is_disabled())
    page.locator('#resume').click()
    page.wait_for_function("__tempo.lap.events.at(-1)?.resumeBeat")
    check(report,'resume starts unscored',page.evaluate('__tempo.lap.events.at(-1).adapt'))


def verify_legacy(page,report):
    details=page.locator('details:has(#old)')
    if details.count():
        details.locator('summary').click()
    else:
        page.get_by_role('button',name='기존 2D',exact=False).click()
    frame=page.frame_locator('#old')
    frame.locator('#setBtn').wait_for(state='visible')
    original=frame.locator('body').evaluate("""()=> ({
        tests:window.__tests, count:[...document.scripts].some(s=>s.textContent.includes('models.length === 67'))
    })""")
    frame.locator('#setBtn').click()
    check(report,'original 67 exercises and 25 self-tests',original['count'] and original['tests']['pass']==25
          and not original['tests']['fails'],original['tests'])


def verify_two_hands(page, report):
    """Hold the gear with the first touch while the second plays the next beat."""
    page.locator('#start2d').click()
    page.wait_for_function("__tempo.lap && __tempo.lap.current(__tempo.clock())?.phaseBeat===4")
    session=page.context.new_cdp_session(page)
    def point(selector,point_id):
        rect=page.locator(selector).bounding_box()
        return {'id':point_id,'x':rect['x']+rect['width']/2,'y':rect['y']+rect['height']/2}
    gear=point('#up',1)
    tap=point('#tap',2)
    extra=dict(tap,id=3,x=tap['x']+8)
    def touch(kind,points):
        session.send('Input.dispatchTouchEvent',{'type':kind,'touchPoints':points})
    touch('touchStart',[gear])
    check(report,'first thumb reserves shift',page.evaluate('__tempo.lap.pendingShift(__tempo.clock())?.index===8'))
    delay=page.evaluate("()=>__tempo.lap.start+5-__tempo.clock()")
    time.sleep(max(0,delay-.008))
    touch('touchStart',[gear,tap])
    touch('touchStart',[gear,tap,extra])
    touch('touchEnd',[])
    page.locator('#tap').focus()
    page.keyboard.down('Space')
    page.keyboard.down('Space')
    page.keyboard.up('Space')
    event=page.evaluate("""()=>{const l=__tempo.lap,e=l.events.find(e=>e.i===5);
        return {result:e?.result, entries:l.scored.filter(e=>e.i===5).length,
                queue:l.pendingShift(__tempo.clock())?.index, trustedTouches:tempoProbe.inputs.length};}""")
    check(report,'overlapping thumbs, duplicate tap and keyboard repeat',event['result']=='on'
          and event['entries']==1 and event['queue']==8 and event['trustedTouches']>=3,event)
    page.locator('#pause').click()
    page.locator('#resume').click()
    page.wait_for_function("__tempo.lap.current(__tempo.clock())?.resumeBeat")
    page.locator('#pause').click()
    page.locator('#resume').click()
    page.wait_for_function("__tempo.lap.current(__tempo.clock())?.run===2")
    page.wait_for_timeout(3200)
    summary=page.evaluate("""()=>{const l=__tempo.lap;
       return {recovery:l.events.filter(e=>e.run===2 && e.resumeBeat).map(e=>e.adapt),
               scored:l.scored.length,queue:l.pendingShift(__tempo.clock())?.gear};}""")
    check(report,'repeated pause restarts four unscored beats with pending shift',
          summary['recovery']==[True]*4 and summary['queue']==2,summary)


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('html', type=Path)
    ap.add_argument('--output', type=Path, required=True)
    ap.add_argument('--chromium',default=os.getenv('CHROMIUM_EXECUTABLE'))
    ap.add_argument('--mode',choices=('full','context-loss','baseline','map','hands'),default='full')
    args=ap.parse_args()
    args.output.mkdir(parents=True,exist_ok=True)
    report={'checks':{}, 'errors':[], 'external_requests':[], 'results':{},
            'artifact_sha256':hashlib.sha256(args.html.read_bytes()).hexdigest()}
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=args.chromium,headless=True,
            args=['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader','--no-sandbox'])
        report['engine']='Chromium '+browser.version
        try:
            page=new_race_page(browser,args.html,report,args.mode in ('map','hands'))
            if args.mode=='hands':
                verify_two_hands(page,report)
            else:
                play(page,args.output,report,args.mode,report['results'])
            if args.mode=='full':
                verify_practice(page,report)
            verify_legacy(page,report)
            check(report,'no external resource requests',not report['external_requests'],report['external_requests'])
            check(report,'no JavaScript errors',not report['errors'],report['errors'])
        finally:
            (args.output/(args.mode+'.json')).write_text(json.dumps(report,ensure_ascii=False,indent=2))
            browser.close()
    if any(not c['pass'] for c in report['checks'].values()):
        raise SystemExit(1)


if __name__=='__main__':
    main()
