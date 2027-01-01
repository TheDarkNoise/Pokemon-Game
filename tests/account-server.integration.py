"""Run only on a disposable directory containing the complete server imports.
Usage: python account-server.integration.py /path/to/disposable-server-copy
Uses actual HTTP routes on fixed localhost port 5190. No production data.
"""
import json, os, pathlib, signal, socket, subprocess, sys, time, urllib.error, urllib.request

root=pathlib.Path(sys.argv[1]).resolve()
data=root/'servidor'/'dados'
primary=data/'contas.json'
assert root.name == 'test-runtime' and (root/'.disposable-account-test').is_file(), 'Use the dedicated marked disposable test-runtime directory'
assert (root/'servidor_contas.mjs').exists()
assert not primary.exists() or json.loads(primary.read_text()) == {}, 'Refusing nonempty store'
if not data.exists(): data.mkdir(parents=True)
# Provide synthetic empty catalogues only where the actual account endpoint
# reads them for an existing save. Not intended as gameplay validation.
(root/'public'/'data').mkdir(parents=True, exist_ok=True)
for p,v in [('public/pokedex.json',{'species':[]}),('public/data/learnset.json',{}),('public/data/golpes.json',{})]:
    (root/p).write_text(json.dumps(v))
def request(route,method='GET',body=None,token=None):
    hd={'Content-Type':'application/json'}
    if token: hd['Authorization']='Bearer '+token
    req=urllib.request.Request('http://127.0.0.1:5190'+route, json.dumps(body).encode() if body is not None else None, hd, method=method)
    try:
        with urllib.request.urlopen(req,timeout=3) as r: return r.status,json.load(r)
    except urllib.error.HTTPError as e: return e.code,json.load(e)
def start(expect_success=True):
    # Check port not already occupied; never touch another service.
    with socket.socket() as sock:
        assert sock.connect_ex(('127.0.0.1',5190)) != 0, 'Port already occupied, refusing test'
    p=subprocess.Popen(['node','servidor.mjs'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
    if not expect_success:
        output=p.communicate(timeout=10)[0]
        assert p.returncode==1 and 'Startup blocked' in output, output
        return p
    for _ in range(80):
        if p.poll() is not None: raise AssertionError(p.communicate()[0])
        try:
            if request('/saude')[0]==200: return p
        except (OSError,urllib.error.URLError): pass
        time.sleep(.1)
    p.terminate(); raise AssertionError('server did not start')
def stop(p):
    p.send_signal(signal.SIGTERM)
    output=p.communicate(timeout=10)[0]
    assert p.returncode==0, output
def current():
    return json.loads(primary.read_text())
p=None
try:
    p=start()
    status,created=request('/conta/criar','POST',{'usuario':'test_ash','senha':'disposable-pass','email':'nobody@example.invalid'})
    assert status==200 and created['save'] is None
    assert current()['test_ash']['senha'] and current()['test_ash']['token']==created['token']
    print('PASS HTTP account creation persisted before response')
    status,logged=request('/conta/entrar','POST',{'usuario':'test_ash','senha':'disposable-pass'})
    assert status==200 and logged['token']!=created['token']
    token=logged['token']
    assert request('/conta/nome','POST',{'nome':'Ash Test'},token)[0]==200
    stop(p);p=None
    assert current()['test_ash']['save']['nome']=='Ash Test'
    print('PASS HTTP login and pending name change flushed on SIGTERM')
    p=start()
    status,save=request('/save',token=token);assert status==200 and save['save']['nome']=='Ash Test'
    assert request('/conta/senha','POST',{'senhaAtual':'disposable-pass','nova':'new-disposable-pass'},token)[0]==200
    assert request('/conta/entrar','POST',{'usuario':'test_ash','senha':'disposable-pass'})[0]==401
    assert request('/conta/entrar','POST',{'usuario':'test_ash','senha':'new-disposable-pass'})[0]==200
    stop(p);p=None
    print('PASS actual restart, existing token/save, password change')
    valid=primary.read_bytes(); primary.write_bytes(b'{"corrupt":')
    start(False);assert primary.read_bytes()==b'{"corrupt":'
    print('PASS corrupted JSON blocks real server startup without overwriting')
    r=subprocess.run(['node','servidor_contas.mjs','--recover',str(primary)],cwd=root,capture_output=True,text=True,check=True)
    recovery=json.loads(r.stdout)
    assert (data/recovery['quarantine']).read_bytes()==b'{"corrupt":'
    assert primary.read_bytes()==valid
    p=start()
    assert request('/conta/entrar','POST',{'usuario':'test_ash','senha':'new-disposable-pass'})[0]==200
    print('PASS offline recovery CLI restores valid account and real login')
    # Runtime write refusal, no false successful account creation response.
    primary.write_bytes(b'{"externally":"replaced"}')
    try:
        status,_=request('/conta/criar','POST',{'usuario':'test_brock','senha':'disposable-pass'})
        assert status!=200, 'save failure falsely acknowledged'
    except (OSError,urllib.error.URLError): pass
    output=p.communicate(timeout=10)[0]
    assert p.returncode==1 and 'Save failed; stopping server' in output,output
    assert primary.read_bytes()==b'{"externally":"replaced"}'
    p=None
    print('PASS runtime external change prevents overwrite and successful response')
finally:
    if p and p.poll() is None:
        p.terminate();p.wait(timeout=10)
