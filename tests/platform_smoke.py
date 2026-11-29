"""Platform smoke for the built Night GP page. Requires Python Playwright and Chromium/WebKit browsers.

python tests/platform_smoke.py dist/index.html --output /tmp/night-gp-smoke
Set NIGHT_GP_CHROMIUM or NIGHT_GP_WEBKIT to test with an installed browser executable.
"""
import argparse
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from hashlib import sha256
import json
import os
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright


COUNTERS = """
(() => {
    const stats = window.frameStats = {callbacks: 0, draws: 0};
    const request = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => request(t => {
        stats.callbacks++;
        callback(t);
    });
    for (const type of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
        if (!type) continue;
        for (const method of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) {
            const original = type.prototype[method];
            if (original) type.prototype[method] = function (...args) {
                stats.draws++;
                return original.apply(this, args);
            };
        }
    }
})();
"""


class QuietFiles(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


@contextmanager
def serve(file):
    handler = partial(QuietFiles, directory=str(file.parent))
    with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}/{file.name}'
        finally:
            server.shutdown()
            thread.join()


def geometry(page):
    return page.evaluate("""() => {
        const items = {};
        for (const id of ['tap', 'down', 'up', 'feedback', 'scene']) {
            const el = document.getElementById(id);
            if (!el) continue;
            const r = el.getBoundingClientRect();
            items[id] = {left:r.x, top:r.y, right:r.right, bottom:r.bottom, width:r.width, height:r.height};
        }
        return {
            width:innerWidth, height:innerHeight, scrollWidth:document.documentElement.scrollWidth,
            elements:items, mode:window.__tempo.mode
        };
    }""")


def inspect_layout(page, width, height, output):
    page.set_viewport_size({'width':width, 'height':height})
    page.wait_for_timeout(180)
    values = geometry(page)
    items = values['elements']
    assert values['scrollWidth'] <= values['width'] + 1, values
    if output:
        page.screenshot(path=str(output / f'layout-{width}x{height}.png'))
    # Keep every measured rectangle; controls must be visible and at least 48px in both axes.
    for name in ('tap', 'down', 'up'):
        box = items[name]
        assert box['left'] >= -1 and box['right'] <= width + 1 and min(box['width'],box['height']) >= 47.9, (name, values)
        assert box['top'] >= -1 and box['bottom'] <= height + 1, (name, values)
    return values


def load(page, url):
    response = page.goto(url, wait_until='load', timeout=60_000)
    assert response.ok, response.status
    page.wait_for_function('window.__tempo && __tempo.mode === "3d"', timeout=35_000)


def idle_draws(page):
    page.wait_for_timeout(300)
    start = page.evaluate('frameStats')
    page.wait_for_timeout(450)
    end = page.evaluate('frameStats')
    assert end['draws'] == start['draws'], (start, end)
    return {'from':start, 'to':end}


def run_chromium(pw, url, output):
    args = ['--no-sandbox','--ignore-gpu-blocklist','--enable-unsafe-swiftshader',
            '--use-gl=angle','--use-angle=swiftshader','--disable-dev-shm-usage']
    browser = pw.chromium.launch(executable_path=os.getenv('NIGHT_GP_CHROMIUM'), args=args)
    try:
        page = browser.new_page(viewport={'width':1366,'height':768}, reduced_motion='reduce')
        page.add_init_script(COUNTERS)
        asset_requests = []
        page.on('request', lambda request: asset_requests.append(request.url.split('/')[-1]))
        load(page, url)
        report = {'version':browser.version, 'preStart':idle_draws(page)}
        start = page.locator('#start')
        start.focus()
        start.press('Space')
        page.wait_for_function('__tempo.lap && !document.querySelector("#tap").disabled')
        page.wait_for_function('__tempo.lap.progress > 0')
        report['keyboardStart'] = True
        page.locator('#tap').focus()
        page.keyboard.press('Space')
        page.locator('#pause').focus()
        page.keyboard.press('Enter')
        page.wait_for_function('document.querySelector("#tap").disabled')
        report['paused'] = idle_draws(page)
        page.locator('#resume').press('Enter')
        page.wait_for_function('!document.querySelector("#tap").disabled')
        page.wait_for_function('__tempo.lap.events.at(-1)?.adapt === true')
        report['keyboardResume'] = True
        report['layouts'] = [inspect_layout(page, w, h, output) for w,h in
                             [(320,568),(360,640),(390,844),(740,360),(844,390),(1366,768),(1920,1080)]]
        page.set_viewport_size({'width':360, 'height':640})
        page.locator('#settings > summary').click()
        page.wait_for_function('document.querySelector("#tap").disabled')
        setting = page.locator('#settings .flyout')
        box = setting.bounding_box()
        assert box and box['x'] >= -1 and box['x']+box['width'] <= 361, box
        report['narrowSettings'] = box
        page.keyboard.press('Escape')
        page.wait_for_function('!document.querySelector("#settings").open')
        assert page.locator('#tap').is_disabled()
        report['closingMenuKeepsPause'] = True

        # The web edition fetches the showroom master only upon first opening.
        assert 'car-garage.glb' not in asset_requests
        page.locator('#settings > summary').click()
        page.locator('#garage').click()
        page.wait_for_function('''() => {
            const canvas = document.querySelector('#garageCanvas');
            return document.querySelector('#garageView').open && !document.querySelector('#garageStatus').textContent
                && canvas.width > 1 && canvas.getContext('webgl2');
        }''', timeout=25_000)
        assert 'car-garage.glb' in asset_requests, asset_requests
        if output:
            page.screenshot(path=str(output / 'garage.png'))
        page.locator('#closeGarage').click()
        page.wait_for_function('!document.querySelector("#garageView").open')
        report['garageClose'] = idle_draws(page)
        report['lazyGarage'] = True
        # A single process snapshot describes this test, not heat or a long-run leak test.
        cdp = page.context.new_cdp_session(page)
        report['heapBytesAtPause'] = cdp.send('Runtime.getHeapUsage')
        return report
    finally:
        browser.close()


def run_webkit(pw, url, output):
    browser = pw.webkit.launch(executable_path=os.getenv('NIGHT_GP_WEBKIT'))
    try:
        page = browser.new_page(**pw.devices['iPhone 13'])
        errors = []
        page.on('pageerror', lambda e:errors.append(str(e)))
        load(page, url)
        initial = geometry(page)
        page.locator('#start').tap()
        page.wait_for_function('__tempo.lap && __tempo.lap.progress > 0 && !document.querySelector("#tap").disabled')
        page.locator('#tap').tap()
        progress = page.evaluate('__tempo.lap.progress')
        page.locator('#pause').tap()
        page.wait_for_function('document.querySelector("#tap").disabled')
        page.locator('#resume').tap()
        page.wait_for_function('__tempo.lap.events.at(-1)?.adapt && !document.querySelector("#tap").disabled')
        if output:
            page.screenshot(path=str(output / 'webkit-iphone13.png'))

        # Keep driving after recovery. Send the three shift requests using the on-screen
        # controls after adaptation and observe the completed timetable independently.
        for phase, button in enumerate(['up', 'up', 'down']):
            page.wait_for_function('''phase => {
                const lap = __tempo.lap, e = lap.current(__tempo.clock());
                return e && e.phase === phase && !e.adapt && !lap.pendingShift(__tempo.clock());
            }''', arg=phase, timeout=20_000)
            page.locator('#' + button).tap()
        page.locator('#result').wait_for(state='visible', timeout=15_000)
        shifts = page.evaluate('__tempo.lap.shiftLog.map(s => s.gear)')
        assert shifts == [2,3,2], shifts
        assert not errors, errors
        return {'version':browser.version, 'profile':'iPhone 13 Linux WebKit emulation',
                'initial':initial, 'progressAfterTouch':progress, 'resumed':True,
                'fullLapShifts':shifts, 'scriptErrors':errors}
    finally:
        browser.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('file', type=Path)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--browser', choices=['both','chromium','webkit'], default='both')
    options = parser.parse_args()
    if options.output:
        options.output.mkdir(parents=True, exist_ok=True)
    with serve(options.file.resolve(strict=True)) as url, sync_playwright() as pw:
        related = [options.file]
        js = options.file.with_name('game.js')
        if js.is_file():
            related.append(js)
        report = {'files':{f.name:sha256(f.read_bytes()).hexdigest() for f in related}}
        for name, test in [('chromium', run_chromium), ('webkit', run_webkit)]:
            if options.browser not in ('both', name):
                continue
            report[name] = test(pw, url, options.output)
            print(f'{name} passed', flush=True)
            if options.output:
                (options.output / 'platform-results.json').write_text(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
