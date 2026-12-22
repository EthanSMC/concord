"""Run with CONCORD_PREVIOUS_TREE pointing at an already-built, trusted 2.3.0 or 2.3.1 checkout.
Uses only disposable loopback services, a synthetic SQLite DB and a synthetic POSIX HOME.
No real signing, hosts or rooms, never contacts an external service.
"""
import contextlib, http.client, json, os, pathlib, socket, sqlite3, subprocess, tempfile, urllib.parse
from contextlib import contextmanager
P = pathlib.Path
NEW = P(__file__).resolve().parents[1]
OLD = P(os.environ['CONCORD_PREVIOUS_TREE']).resolve()
REPO = 'https://github.com/example/isolated'
OLD_VERSION=json.loads((OLD/'package.json').read_text())['version']
assert NEW != OLD and OLD_VERSION in ('2.3.0','2.3.1')
LAUNCH = """import {createChannelServer} from './dist/server.js';import {ChannelStore} from './dist/store.js';
const store=new ChannelStore(process.env.FIXTURE_DB,undefined,true);
const s=createChannelServer({store,host:'127.0.0.1',port:Number(process.env.FIXTURE_PORT)});
const {url}=await s.start(); console.log(url);process.on('SIGTERM',async()=>{await s.stop();store.close();process.exit(0)});"""
@contextmanager
def server(root,db,port):
    p=subprocess.Popen(['node','--input-type=module','-e',LAUNCH],cwd=root,stdout=subprocess.PIPE,text=True,
        env={'PATH':os.environ['PATH'],'FIXTURE_DB':str(db),'FIXTURE_PORT':str(port)})
    try:
        origin=p.stdout.readline().strip()
        u=urllib.parse.urlsplit(origin); assert u.hostname in ('127.0.0.1','localhost') and u.port,origin
        yield origin
    finally:
        p.terminate()
        try: p.wait(5)
        except subprocess.TimeoutExpired: p.kill(); p.wait(2)
def post(origin,path,data,headers={}):
    u=urllib.parse.urlsplit(origin); assert u.hostname in ('127.0.0.1','localhost')
    h=http.client.HTTPConnection(u.hostname,u.port,timeout=10)
    h.request('POST','/api/'+path,body=json.dumps(data),headers={'Content-Type':'application/json','Origin':origin,**headers})
    r=h.getresponse();st=r.status;cookie=(r.getheader('set-cookie') or '').split(';')[0];doc=json.loads(r.read());h.close()
    return st,doc,cookie
def command(root,home,url,room,tool,op):
    p=subprocess.run(['node',str(root/'scripts/native-host.mjs'),'host-'+op,tool,room,REPO],input='',capture_output=True,text=True,check=True,
        timeout=20,env={'HOME':str(home),'PATH':os.environ['PATH'],'CONCORD_NATIVE_ORIGIN':url})
    return json.loads(p.stdout)
def snapshot(db,id):
    with contextlib.closing(sqlite3.connect(db)) as con:
        return con.execute('SELECT h.id,h.pub,h.fp,h.member,h.start,h.until,m.revoked_at FROM native_host_requests h JOIN members m ON m.id=h.member WHERE h.id=?',(id,)).fetchone()
def verify(db):
    with contextlib.closing(sqlite3.connect(db)) as con:
        assert con.execute('PRAGMA integrity_check').fetchone()==('ok',)
        assert not con.execute('PRAGMA foreign_key_check').fetchall()
def main():
  with tempfile.TemporaryDirectory() as tmp:
    top=P(tmp);home=top/'dot';home.mkdir(mode=0o700);db=top/'synthetic.db'
    with server(OLD,db,0) as origin:
        port=urllib.parse.urlsplit(origin).port
        sc,user,cookie=post(origin,'human/create',{'name':'QA owner'}); assert sc in (200,201)
        sc,res,_=post(origin,'rooms',{'name':'QA migration','repoUrl':REPO},{'Cookie':cookie,'Authorization':'Bearer '+user['id']});assert sc==201
        room=res['room']['id']; headers={'Cookie':cookie,'Authorization':'Bearer '+user['id']+':'+room}
        def owner(op,**kw):return post(origin,'room/native-hosts/'+op,{'roomId':room,**kw},headers)[:2]
        p=command(OLD,home,origin,room,'dot','pair');id=p['requestId'];fp=p['fingerprint']
        assert owner('approve',id=id,fingerprint=fp)[0]==200
        claimed=command(OLD,home,origin,room,'dot','claim'); member=claimed['memberId'];assert claimed['tasks'] is False
        before=snapshot(db,id);assert before[5] and not before[-1]
    verify(db)
    def portable_status(root):return command(root,home,origin,room,'dot','status')
    with server(NEW,db,port):
        assert snapshot(db,id)==before
        current=portable_status(OLD);assert (current['duration'],current['expiresAt'],current['memberId'],current['tasks'])==('24h',before[5],member,False)
        with contextlib.closing(sqlite3.connect(db)) as src, contextlib.closing(sqlite3.connect(top/'restore-copy.db')) as dst: src.backup(dst)
        print(f'PASS old {OLD_VERSION} issued genuine finite grant; candidate preserved persisted identity, member, cursor, deadline and permissions; old sidecar operates.')
    with server(OLD,top/'restore-copy.db',port):
        assert portable_status(OLD)['memberId']==member
    verify(top/'restore-copy.db')
    with server(NEW,db,port):
        assert owner('extend-grant',id=id,duration='ongoing',fingerprint='0'*64)[0]!=200
        assert portable_status(NEW)['expiresAt']==before[5]
        assert owner('extend-grant',id=id,duration='ongoing',fingerprint=fp)[0]==200
        p2=portable_status(NEW);assert p2['expiresAt'] is None and p2['memberId']==member and not p2['tasks'] and p2['peers']==[]
    with server(NEW,db,port):
        assert portable_status(NEW)['duration']=='ongoing'
        status,_=owner('revoke',id=id);assert status==200
        assert portable_status(OLD)['state']=='revoked'
    verify(db)
    with server(OLD,db,port):
        assert portable_status(OLD)['state']=='revoked'
    verify(db)
    print('PASS independent pre-promotion snapshot restored with old binary; promoted grant survives restart only after owner confirmation; fencing before downgrade preserves revocation, integrity and FKs.')
if __name__=='__main__':main()
