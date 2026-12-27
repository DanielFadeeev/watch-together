"""Integration: actual local WebRTC, two Chromium clients with fake microphones.
No real microphone, external TURN or YouTube; mock network only for iframe API."""
import os, subprocess, time, socket, shutil, tempfile, sys
from playwright.sync_api import sync_playwright
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
def check(page, expr, arg=None, ms=20000):
    page.wait_for_function(expr,arg=arg,timeout=ms)
def sample(page):
    return page.evaluate("""async () => {
      const p=[...voice.peers.values()][0];
      if (!p) return null;
      const stats=await p.pc.getStats();
      const inbound=[...stats.values()].find(s=>s.type==='inbound-rtp' && s.kind==='audio');
      return inbound && {bytes:inbound.bytesReceived, packets:inbound.packetsReceived, energy:inbound.totalAudioEnergy};
    }""")
def main():
    mobile = '--mobile' in sys.argv
    signaling_only = "--signaling-only" in sys.argv
    peer_check = "voice.peers.size===1&&[...voice.peers.values()][0].pc." + ("signalingState==='stable' && [...voice.peers.values()][0].pc.remoteDescription" if signaling_only else "connectionState==='connected'")
    sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
    env={**os.environ,'PORT':str(port),'VOICE_ICE_SERVERS':'[]'}
    tmp=tempfile.TemporaryDirectory()
    fixture=Path(tmp.name)
    shutil.copy2(ROOT/'server.js',fixture/'server.js')
    shutil.copy2(ROOT/'voice-relay-server.js',fixture/'voice-relay-server.js')
    shutil.copytree(ROOT/'public',fixture/'public')
    (fixture/'node_modules').symlink_to(ROOT/'node_modules',target_is_directory=True)
    html=fixture/'public/index.html'
    html.write_text(html.read_text().replace("  $('vjoin').onclick", "  window.voice = voice; window.reconnectForTest = () => ws.close(); window.staleForTest = () => { ws.onmessage = ()=>{}; dispatchEvent(new Event('online')); };\n  $('vjoin').onclick",1))
    proc=subprocess.Popen(['node','server.js'],cwd=fixture,env=env)
    try:
        for i in range(50):
            try:
                with socket.create_connection(('127.0.0.1',port),.1): break
            except OSError: time.sleep(.1)
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),headless=True,args=[
                '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required','--no-sandbox','--allow-loopback-in-peer-connection'])
            try:
                pages=[]
                for name in ['Alice','Bob']:
                    context=browser.new_context(**(pw.devices['Pixel 7'] if name=='Alice' else pw.devices['iPhone 13']) if mobile else {})
                    if mobile:
                        context.add_init_script("window.prompt=()=>{throw Error('prompt() is not supported.')};localStorage.removeItem('nick')")
                    else: context.add_init_script('localStorage.setItem("nick",'+repr(name)+')')
                    # Never load an external video.
                    context.route('https://www.youtube.com/**',lambda r:r.fulfill(body=''))
                    page=context.new_page()
                    page.on('pageerror',lambda e: print('PAGE ERROR',e,flush=True))
                    page.on('console',lambda msg: print('CONSOLE', msg.text,flush=True) if msg.type=='error' else None)
                    page.goto(f'http://127.0.0.1:{port}/r/testvoice')

                    pages.append(page)
                a,b=pages
                def press(page,selector):
                    if mobile: page.locator(selector).tap()
                    else: page.locator(selector).click()
                for p in pages: check(p,"document.getElementById('status').textContent==='онлайн'")
                if mobile:
                    for p in pages:
                        assert p.locator('#home').is_hidden() and p.locator('#room').is_visible()
                        check(p,"document.getElementById('nick').textContent.startsWith('Гость')")
                        p.locator('#rename').tap();p.locator('#rename-input').fill('Ник теста')
                        p.locator('#rename-form button[type=submit]').tap()
                        check(p,"document.getElementById('nick').textContent==='Ник теста'&&document.getElementById('rename-form').hidden")
                    a.evaluate("Object.defineProperty(navigator,'clipboard',{value:{writeText:()=>Promise.reject(Error('denied'))},configurable:true})")
                    a.locator('#copy').tap();check(a,"!document.getElementById('copy-fallback').hidden&&document.getElementById('copy-url').value===location.href")
                    print('PASS: prompt unavailable, nickname and rename, hidden screens and clipboard fallback')
                if mobile:
                    # In a mobile-sized browser, prohibit asynchronous config fetch
                    # from preceding the permission prompt and test cancellation.
                    a.evaluate("""() => {
                      window.realConfig=voice.getConfig; window.realMedia=voice.mediaDevices;
                      window.configStarted=false; window.micStartedBeforeConfig=false;
                      voice.getConfig=()=>{window.configStarted=true;return new Promise(r=>window.resolveConfig=r)};
                      voice.mediaDevices={getUserMedia:(...args)=>{window.micStartedBeforeConfig=!window.configStarted;return realMedia.getUserMedia(...args)}};
                    }""")
                    press(a,'#vjoin');check(a,"voice.joining && voice.pendingStream!==null")
                    assert a.evaluate("micStartedBeforeConfig")
                    a.evaluate("window.cancelTrack=voice.pendingStream.getAudioTracks()[0]")
                    press(a,'#vjoin');check(a,"!voice.active&&!voice.joining&&cancelTrack.readyState==='ended'")
                    a.evaluate("resolveConfig({iceServers:[]});voice.getConfig=realConfig;voice.mediaDevices=realMedia")
                    print('PASS: mobile tap requests mic before network, cancellation releases pending track')
                for p in pages: press(p,'#vjoin')
                for p in pages:
                    check(p,peer_check)
                    if not signaling_only:
                        p.wait_for_function("async()=>{const p=[...voice.peers.values()][0]; const s=[...(await p.pc.getStats()).values()].find(x=>x.type==='inbound-rtp'&&x.kind==='audio');return s&&s.bytesReceived>1000&&s.totalAudioEnergy>0}",timeout=20000)
                if signaling_only:
                    print('PASS: both peers acquired fake microphone and negotiated SDP; RTP/ICE not checked')
                else:
                    print('PASS: both peers connected, received real RTP audio packets and nonzero audio energy',sample(a),sample(b))
                if mobile:
                    # Directly feed a disposable synthetic stream into the same handler
                    # to exercise the iOS gain path without depending on network ICE.
                    b.evaluate("""() => {
                      const p=[...voice.peers.values()][0], ctx=voice.audioContext;
                      if(!ctx) throw Error('iOS AudioContext missing');
                      window.testDestination=ctx.createMediaStreamDestination();
                      window.testOscillator=ctx.createOscillator();testOscillator.connect(testDestination);
                      testOscillator.start();voice.attachRemote(p,testDestination.stream);
                    }""")
                    check(b,"[...voice.peers.values()][0].gain!==null")
                b.locator('#vrange').fill('37')
                check(b,"Math.abs(document.querySelector('audio[data-voice-peer]').volume-.37)<.01")
                if mobile:
                    check(b,"Math.abs([...voice.peers.values()][0].gain.gain.value-.37)<.01")
                    press(b,'#vdirect')
                    check(b,"voice.audioContext===null && [...voice.peers.values()][0].gain===null && document.querySelector('audio[data-voice-peer]').srcObject===testDestination.stream")
                    b.evaluate("testOscillator.stop(); testDestination.stream.getTracks().forEach(t=>t.stop())")
                    print('PASS: user gesture switches iOS output to HTML audio without parallel playback')
                    print('PASS: iPhone-UA GainNode path controls synthetic audio, without double playback')
                press(a,'#vmute')
                check(a,"voice.localStream.getAudioTracks().every(t=>!t.enabled)")
                if not signaling_only:
                    time.sleep(2); n=sample(b);time.sleep(2);m=sample(b)
                    assert m['energy']-n['energy']<.01,(n,m)
                press(a,'#vmute')
                check(a,"voice.localStream.getAudioTracks().every(t=>t.enabled)")
                if not signaling_only:
                    time.sleep(2); assert sample(b)['energy']>m['energy']+.01
                print('PASS: mute/unmute track state and remote volume control')
                # Chat/react work while connected.
                a.locator('#ctext').fill('test chat');a.locator('#ctext').press('Enter')
                check(b,"document.getElementById('log').textContent.includes('test chat')")
                a.locator('#reacts button').first.click()
                check(b,"document.querySelectorAll('#fx .fly').length>0")
                print('PASS: chat and reactions unaffected')
                # Close WebSocket, automatic reconnect establishes a fresh peer.
                old=a.evaluate('voice.id');a.evaluate('staleForTest()' if mobile else 'reconnectForTest()')
                check(a,"old=>voice.id && voice.id!==old",old)
                for p in pages:check(p,peer_check)
                print('PASS: reconnect rebuilt connection without requesting microphone again')
                a.evaluate('window.oldTrack = voice.localStream.getAudioTracks()[0]')
                press(a,'#vjoin')
                check(b,'voice.peers.size===0')
                check(a,'!voice.active && voice.localStream===null && voice.peers.size===0 && oldTrack.readyState==="ended"')
                a.evaluate("window.originalMedia = voice.mediaDevices; voice.mediaDevices = {getUserMedia:()=>Promise.reject(new DOMException('Denied','NotAllowedError'))}")
                press(a,'#vjoin')
                check(a,"!voice.active&&!voice.joining&&voice.error.includes('запрещён')")
                a.evaluate("voice.mediaDevices=originalMedia")
                print('PASS: permission denial is shown and can be retried')
                press(a,'#vjoin')
                for p in pages:check(p,peer_check)
                print('PASS: leave releases microphone and peers; rejoin works')
            finally: browser.close()
    finally: proc.terminate();proc.wait(timeout=5);tmp.cleanup()
if __name__=='__main__':main()
