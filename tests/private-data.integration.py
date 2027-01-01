"""Verify actual Vite config against disposable account fixture, never live data."""
import pathlib, subprocess, sys, time, urllib.error, urllib.request, socket
root=pathlib.Path(sys.argv[1]).resolve()
assert root.name=='test-runtime' and (root/'.disposable-account-test').is_file()
file=root/'servidor/dados/contas.json'
assert file.exists()
paths=['/servidor/dados/contas.json','/servidor/dados/contas-backups/'+next((file.parent/'contas-backups').glob('contas-*.json')).name,'/servidor/%64ados/contas.json','/@fs/'+str(file).lstrip('/')]
# Force loopback; no router or tunnel changes.
with socket.socket() as sock: assert sock.connect_ex(('127.0.0.1',15300))!=0
proc=subprocess.Popen(['node','node_modules/vite/bin/vite.js','--host','127.0.0.1','--port','15300','--strictPort'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
try:
    (root/'public'/'health.txt').write_text('fixture')
    def get(p):
        try:
            with urllib.request.urlopen('http://127.0.0.1:15300'+p,timeout=2) as r: return r.status,r.read()
        except urllib.error.HTTPError as e:return e.code,e.read()
    for _ in range(60):
        try:
            if get('/health.txt')==(200,b'fixture'):break
        except OSError:pass
        time.sleep(.1)
    else: raise AssertionError('vite not ready')
    for p in paths:
        status,body=get(p)
        assert status in (403,404) and b'fictional-token' not in body and b'externally' not in body,(p,status)
        print('PASS Vite private account path blocked:',status,p if not p.startswith('/@fs/') else '/@fs/<absolute data path>')
finally:
    proc.terminate(); proc.communicate(timeout=10)
