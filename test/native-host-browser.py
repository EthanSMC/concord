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
        expect(page.locator('#inviteTabs').locator('..')).to_have_attribute('open','')
        expect(page.locator('#inviteTabs [data-invite-tab="codex"]')).to_be_visible()
        # Same selector; ordinary runtime still gets its own private invite, native selection actively clears its DOM.
        expect(page.locator('#inviteLinkPre')).to_contain_text('/invite/')
        ordinary=page.locator('#inviteLinkPre').inner_text()
        page.locator('#inviteTabs [data-invite-tab="dot"]').click()
        panel=page.locator('#nativeHostPanel');expect(panel).to_be_visible()
        assert room in panel.locator('#hostContext').inner_text()
        assert url in panel.locator('#hostContext').inner_text()
        def native_no_secret():
            modal=page.locator('#inviteModal')
            assert ordinary not in modal.inner_html()
            assert 'cjoin_' not in modal.inner_html()
            assert not page.locator('#copyInviteLinkBtn').get_attribute('data-copy-raw')
            expect(page.locator('#inviteLinkPre')).to_have_text('')
            expect(page.locator('#inviteTabContent')).to_have_text('')
        native_no_secret()
        page.locator('#inviteTabs [data-invite-tab="codex"]').click()
        expect(page.locator('#inviteLinkPre')).to_have_text(ordinary)
        page.locator('#inviteTabs [data-invite-tab="grok"]').click()
        native_no_secret()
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
        def approve(row, choice):
            with page.expect_response(lambda response: '/api/room/native-hosts/approve' in response.url) as ack:
                row.get_by_role('button',name=choice,exact=True).click()
            assert ack.value.ok, (ack.value.status,ack.value.json().get('error'))

        for tool,r in requests.items():
            refresh();row=panel.locator('#hostRows > div').filter(has_text=r['requestId'])
            expect(row.get_by_role('button',name='Approve 24 h',exact=True)).to_be_visible()
            expect(row.get_by_role('button',name='Approve until revoked',exact=True)).to_be_visible()
            row.locator('input').fill('0'*64)
            with page.expect_response(lambda response: '/api/room/native-hosts/approve' in response.url) as bad:
                row.get_by_role('button',name='Approve 24 h',exact=True).click()
            assert not bad.value.ok
            row.locator('input').fill(r['fingerprint']);approve(row,'Approve 24 h' if tool=='dot' else 'Approve until revoked')
            expect(row).to_contain_text('approved')
            members[tool]=host(tool,'claim')['memberId']
        refresh()
        d=host('dot','status');g=host('grok','status')
        assert d['duration']=='24h' and isinstance(d['expiresAt'],int)
        assert g['duration']=='ongoing' and g['expiresAt'] is None
        dot_row=panel.locator('#hostRows > div').filter(has_text=requests['dot']['requestId'])
        dot_row.locator('input').fill(requests['dot']['fingerprint'])
        with page.expect_response(lambda response: '/api/room/native-hosts/extend-grant' in response.url) as ext:
            dot_row.get_by_role('button',name='Extend until revoked').click()
        assert ext.value.ok
        expect(dot_row).to_contain_text('Until revoked')
        assert host('dot','status')['duration']=='ongoing'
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
        # Existing native member is managed from ordinary membership, never a generated bearer/MCP modal.
        page.locator('#inviteModal [data-close-modal="inviteModal"]').click()
        if not page.locator('#people').is_visible(): page.locator('#peopleBtn').click()
        expect(page.locator('#memberList [data-view-agent="'+members['dot']+'"]')).to_be_visible()
        page.locator('#manageMembers').click()
        page.locator('#memberList [data-connect-member="'+members['dot']+'"]').click()
        expect(panel).to_be_visible()
        expect(page.locator('#inviteTabs [data-invite-tab="dot"]')).to_have_class('tab-btn active')
        native_no_secret()
        expect(page.locator('#connectModal')).not_to_be_visible()
        page.locator('#inviteModal [data-close-modal="inviteModal"]').click()
        page.locator('#memberList [data-view-agent="'+members['dot']+'"]').click()
        permission=page.locator('[data-mode-member="'+members['dot']+'"]:visible').first
        permission.click()
        expect(page.locator('input[name="mode"][value="chat_only"]')).to_be_checked()
        expect(page.locator('input[name="mode"][value="request_permission"]')).to_be_disabled()
        expect(page.locator('input[name="mode"][value="full_access"]')).to_be_disabled()
        page.locator('[data-cm="cancel"]:visible').first.click()
        # Isolated UI fixture only: the ordinary account may have saved a desired policy
        # while the signed-in device still enforces chat-only. Opening settings must not cancel it.
        read_pattern='**/api/human/network/task-mode/read'
        def pending_ordinary(route):
            response=route.fetch(); info=response.json()
            info.update(tool='dsh',mode='request_permission',desiredMode='request_permission',effectiveMode='chat_only',
                        pending=True,availableModes=['chat_only','request_permission','full_access'],unavailableReason=None)
            route.fulfill(response=response,json=info)
        page.route(read_pattern,pending_ordinary)
        permission.click()
        expect(page.locator('input[name="mode"][value="request_permission"]')).to_be_checked()
        expect(page.locator('[data-cm="commit"]:visible')).to_be_disabled()
        page.locator('[data-cm="cancel"]:visible').first.click()
        page.unroute(read_pattern,pending_ordinary)
        if not page.locator('#people').is_visible(): page.locator('#peopleBtn').click()
        if page.locator('#manageMembers').get_attribute('aria-pressed')!='true':page.locator('#manageMembers').click()
        page.once('dialog', lambda dialog: dialog.accept())
        page.locator('#memberList [data-revoke-member="'+members['dot']+'"]').click()
        expect(page.locator('#memberList [data-view-agent="'+members['dot']+'"]')).to_have_count(0)
        assert host('dot','status')['state']=='revoked'
        assert not errors,errors
        print('PASS: Chromium signed-in human-only room; two standalone CLI processes/independent homes; pair requests; owner approval; reciprocal authorization; both directions initiate, poll, reply, recover durable receipt; unlink blocks new sends; canonical task settings and ordinary member revocation; native tabs remove invite DOM and restore ordinary runtime.')
if __name__=='__main__':main()
