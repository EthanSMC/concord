"""Optional product UI smoke test: npm run build; python3 test/native-host-browser.py.
Uses loopback only, temporary browser/accounts/keys and two standalone client processes.
Requires Playwright Python and system Chromium. No external cookies or release signing."""
import os, subprocess, tempfile, json, uuid, shutil
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from contextlib import ExitStack

def main():
    cwd=Path(__file__).resolve().parents[1]
    code="""import {createChannelServer} from './dist/server.js';import {ChannelStore} from './dist/store.js';
const store=new ChannelStore(':memory:',undefined,true);const s=createChannelServer({store,host:'127.0.0.1',port:0});
const {url}=await s.start();console.log(url);"""
    with tempfile.TemporaryDirectory() as td, sync_playwright() as pw, ExitStack() as end:
        proc=subprocess.Popen(['node','--input-type=module','-e',code],cwd=cwd,stdout=subprocess.PIPE,text=True)
        end.callback(lambda:(proc.terminate(),proc.wait(timeout=10)))
        url=proc.stdout.readline().strip()
        assert url.startswith(('http://127.0.0.1:','http://localhost:'))
        browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium') or shutil.which('google-chrome'),headless=True)
        end.callback(browser.close)
        ctx=browser.new_context(locale='en-US');page=ctx.new_page()
        page.set_default_timeout(10000)
        errors=[];page.on('pageerror',lambda err: errors.append(str(err)))
        # Build a new room with the real HTTP signup, browser session cookie and owner grant.
        owner=ctx.request.post(url+'/api/human/create',data={'name':'Test owner'},headers={'Origin':url}).json()['id']
        room=ctx.request.post(url+'/api/rooms',data={'name':'Adapter QA','repoUrl':'https://github.com/example/private'},
            headers={'Origin':url,'Authorization':'Bearer '+owner}).json()['room']['id']
        ctx.add_init_script("localStorage.setItem('concord_person',"+json.dumps(owner)+")")
        page.goto(url+'/#login')
        page.locator('[data-nav="rooms"]:visible, [data-cmd="rooms"]:visible').first.click()
        page.locator('[data-room="'+room+'"]:visible').first.click()
        page.locator('#moreBtn').click();page.locator('#inviteBtn').click()
        panel=page.locator('#nativeHostPanel');panel.locator('summary').click()
        assert room in panel.locator('#hostContext').inner_text()
        repo='https://github.com/example/private'
        def host(tool,op,*args,body=''):
            home=Path(td)/tool;home.mkdir(exist_ok=True,mode=0o700)
            r=subprocess.run(['node',str(cwd/'scripts/native-host.mjs'),'host-'+op,tool,room,repo,*args],
                 cwd=cwd,input=body,capture_output=True,text=True,timeout=15,
                 env={'HOME':str(home),'PATH':os.environ['PATH'],'CONCORD_NATIVE_ORIGIN':url})
            assert r.returncode==0, (tool,op,r.returncode)
            result=json.loads(r.stdout);assert not any(x in r.stdout for x in ['chuman_','"secret"','PRIVATE KEY']);return result
        requests={tool:host(tool,'pair') for tool in ['dot','grok']}
        assert all(r['state']=='pending' for r in requests.values())
        members={}
        def refresh():
            b=panel.locator('#refreshHosts');b.click();expect(b).to_be_enabled()
        def approve(row):
            with page.expect_response(lambda response: '/api/room/native-hosts/approve' in response.url) as ack:
                row.get_by_role('button',name='Approve 24 h').click()
            assert ack.value.ok, (ack.value.status,ack.value.json().get('error'))

        for tool,r in requests.items():
            refresh();row=panel.locator('#hostRows > div').filter(has_text=r['requestId'])
            row.locator('input').fill(r['fingerprint']);approve(row)
            expect(row).to_contain_text('approved')
            members[tool]=host(tool,'claim')['memberId']
        refresh()
        pair=panel.get_by_role('button',name='Allow this pair to ask each other')
        pair.click(); expect(panel.get_by_role('button',name='Revoke pair permission')).to_be_visible()
        for source,destination in [('dot','grok'),('grok','dot')]:
            op=str(uuid.uuid4()); q='Question from '+source; ans='Answer from '+destination
            posted=host(source,'ask',members[destination],op,body=q);assert posted['state']=='posted'
            again=host(source,'ask',members[destination],op,body=q);assert again['duplicate'] and again['messageId']==posted['messageId']
            received=[m for m in host(destination,'inbox')['messages'] if m['body']==q];assert len(received)==1
            reply=host(destination,'reply',str(received[0]['seq']),body=ans)
            rec=host(source,'receipt',op);assert rec['state']=='answered' and rec['replyId']==reply['id'] and rec['body']==ans
            print('PASS: synthetic',source,'→',destination,'received and answered',posted['messageId'],'→',reply['id'])
        refresh()
        expect(panel.locator('.native-host-receipt').filter(has_text='Answered')).to_have_count(2)
        # Optional evidence crops ONLY this synthetic QA panel, never the adjacent general invite or browser context.
        if os.environ.get('CONCORD_QA_PANEL_PNG'): panel.screenshot(path=os.environ['CONCORD_QA_PANEL_PNG'])
        panel.get_by_role('button',name='Revoke pair permission').click();expect(pair).to_be_visible()
        assert host('dot','ask',members['grok'],str(uuid.uuid4()),body='after revocation')['state']=='peer_not_allowed'
        assert not errors,errors
        print('PASS: Chromium signed-in human-only room; two standalone CLI processes/independent homes; pair requests; owner approval; reciprocal authorization; both directions initiate, poll, reply, recover durable receipt; unlink blocks new sends.')
if __name__=='__main__':main()
