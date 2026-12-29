"""Actual WebSocket+AudioWorklet fallback with synthetic tone on two mobile Chromium profiles.
No microphone access, no Internet video, no real users. Default mode injects ICE failure.
--automatic exercises the real watchdog on a test environment without a working direct ICE path.
"""
import os,subprocess,time,socket,shutil,tempfile,sys
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1]
def check(page,expr,arg=None,ms=20000):
    page.wait_for_function(expr,arg=arg,timeout=ms)
def main():
    tls='--tls' in sys.argv
    automatic='--automatic' in sys.argv
    sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
    with tempfile.TemporaryDirectory() as td:
        fixture=Path(td)
        for f in ['server.js','voice-relay-server.js']:shutil.copy2(ROOT/f,fixture/f)
        shutil.copytree(ROOT/'public',fixture/'public')
        if tls:
            subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',str(fixture/'test-key.pem'),'-out',str(fixture/'test-cert.pem')],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            server=fixture/'server.js'
            server.write_text(server.read_text().replace("const http = require('http');","const http = require('https');",1).replace("http.createServer((req, res)","http.createServer({key:fs.readFileSync(path.join(__dirname,'test-key.pem')),cert:fs.readFileSync(path.join(__dirname,'test-cert.pem'))},(req, res)",1))
        (fixture/'node_modules').symlink_to(ROOT/'node_modules',target_is_directory=True)
        html=fixture/'public/index.html'
        html.write_text(html.read_text().replace("  $('vjoin').onclick","  window.voice=voice; window.failTest=()=>voice.reportRelay([...voice.peers.values()][0],'failed'); window.recoverTest=()=>voice.reportRelay([...voice.peers.values()][0],'connected');\n  $('vjoin').onclick",1))
        proc=subprocess.Popen(['node','server.js'],cwd=fixture,env={**os.environ,'PORT':str(port),'VOICE_ICE_SERVERS':'[]','VOICE_WSS_RELAY':'1'})
        try:
            for i in range(50):
                try:
                    with socket.create_connection(('127.0.0.1',port),.1):break
                except OSError:time.sleep(.1)
            with sync_playwright() as pw:
                browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),headless=True,args=['--no-sandbox','--autoplay-policy=no-user-gesture-required'])
                try:
                    pages=[]
                    for name,device in [('Alice','Pixel 7'),('Bob','iPhone 13')]:
                        ctx=browser.new_context(**pw.devices[device],ignore_https_errors=tls)
                        ctx.add_init_script('localStorage.setItem("nick",'+repr(name)+')')
                        # Real audio graph, synthetic oscillator instead of capturing a user.
                        ctx.add_init_script("""Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
                          const ctx=new AudioContext(),osc=ctx.createOscillator(),gain=ctx.createGain(),dst=ctx.createMediaStreamDestination();
                          gain.gain.value=.12;osc.frequency.value=440;osc.connect(gain);gain.connect(dst);osc.start();await ctx.resume();
                          window.synthetic={ctx,osc,gain,dst};return dst.stream;
                        }}})""")
                        ctx.route('https://www.youtube.com/**',lambda r:r.fulfill(body=''))
                        def config(route):
                            assert route.request.headers.get('ngrok-skip-browser-warning')=='true'
                            route.continue_()
                        ctx.route('**/voice-config',config)
                        page=ctx.new_page();page.on('pageerror',lambda e:print('PAGE ERROR',e,flush=True));page.goto(f'{"https" if tls else "http"}://127.0.0.1:{port}/r/testrelay');assert page.evaluate('window.isSecureContext')
                        check(page,"document.getElementById('status').textContent==='онлайн'");pages.append(page)
                    a,b=pages
                    a.locator('#vrelay').tap()
                    for p in pages:p.locator('#vjoin').tap()
                    for p in pages:check(p,"voice.peers.size===1&&voice.active&&voice.relayAvailable")
                    if not automatic: a.evaluate('failTest()')
                    check(b,"voice.relayWait.size===1&&voice.relay.active.size===0")
                    assert a.evaluate("voice.relay.framesSent===0")
                    b.locator('#vrelay').tap()
                    for p in pages:
                        check(p,"voice.relay.active.size===1&&voice.relay.framesSent>10&&voice.relay.framesPlayed>10")
                        check(p,"[...voice.peers.values()][0].relayActive&&document.querySelector('[data-voice-peer]').srcObject===null")
                    print('PASS: consent + '+('actual ICE watchdog failure' if automatic else 'simulated ICE failure')+' activate real '+('WSS/TLS' if tls else 'WebSocket')+' frames, AudioWorklet encoding and scheduled Web Audio playback')
                    a.locator('#vmute').tap();time.sleep(.5);n=a.evaluate("voice.relay.framesSent");time.sleep(.8);assert a.evaluate("voice.relay.framesSent") == n
                    a.locator('#vmute').tap();check(a,f"voice.relay.framesSent>{n+4}")
                    a.evaluate("synthetic.gain.gain.value=0");time.sleep(.9);n=a.evaluate("voice.relay.framesSent");time.sleep(.9);assert a.evaluate("voice.relay.framesSent")==n
                    print('PASS: mute and VAD stop transmission; unmute resumes active speech')
                    b.locator('#vrange').fill('37');check(b,"Math.abs([...voice.relay.players.values()][0].gain.gain.value-.37)<.01")
                    b.locator('#vrelay').tap()
                    for p in pages:check(p,"voice.relay.active.size===0&&voice.relay.capture===null")
                    print('PASS: consent revoked, both clients stop capture/playback')
                    b.locator('#vrelay').tap()
                    for p in pages:check(p,"voice.relay.active.size===1")
                    # Once the failed side reports direct recovery the relay stops.
                    for p in pages: p.evaluate('recoverTest()')
                    for p in pages:check(p,"voice.relay.active.size===0")
                    print('PASS: direct recovery returns to WebRTC; relay disabled')
                    a.evaluate('failTest()')
                    for p in pages:check(p,"voice.relay.active.size===1")
                    a.locator('#vjoin').tap();check(b,"voice.relay.active.size===0&&voice.peers.size===0")
                    check(a,"voice.relay.ctx===null&&!voice.active")
                    print('PASS: leave removes relay, peer nodes and mic resources')
                finally:browser.close()
        finally:proc.terminate();proc.wait(timeout=5)
if __name__=='__main__':main()
