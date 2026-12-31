// A local, read-only preview. No direct access from the browser to the
// upstream session. There is no proxy for arbitrary URLs or task operations.
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {AccessEnded} from './room-preview-data.mjs';
import {roomPage} from './room-preview-page.mjs';

export async function servePreview(snapshot,{lifetime=8*3600000,idle=2*3600000,port=0,instance}={}){
  const token=()=>randomBytes(32).toString('base64url');
  if (instance!==undefined && !/^[a-f0-9]{20}$/.test(instance)) throw Error('Invalid preview name');
  const scope='/room/'+(instance??randomBytes(10).toString('hex'))+'/';
  let launch='/open/'+token(), credential=token(), request, origin;
  let expires=Date.now()+lifetime, lastSeen=Date.now();
  const expired=()=>Date.now()>=expires||Date.now()-lastSeen>=idle;
  const host='127.0.0.1';
  const document=roomPage();
  const server=createServer(async(req,res)=>{
    const html='text/html; charset=utf-8',json='application/json; charset=utf-8';
    const send=(status,body='',type='text/plain; charset=utf-8')=>{
      res.writeHead(status,{'Content-Type':type});
      res.end(body);
    };
    res.setHeader('Cache-Control','private, no-store, max-age=0');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    res.setHeader('X-Robots-Tag','noindex, nofollow');
    res.setHeader('Content-Security-Policy',"default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'");
    if(req.method!=='GET'||req.headers.host!==origin.slice(7)||
      (req.headers.origin && req.headers.origin!==origin)) return send(403);
    if(expired()) return send(410);
    if(launch && req.url===launch){
      launch=null;
      res.setHeader('Set-Cookie','room_preview='+credential+'; Path='+scope+'; SameSite=Strict; HttpOnly');
      res.setHeader('Location',scope);
      return send(303);
    }
    if(![scope,scope+'data'].includes(req.url)) return send(404);
    if(!credential || !req.headers.cookie?.split(/;\s*/).includes('room_preview='+credential))
      return send(403,'请在本机已授权的预览窗口打开。');
    if(req.url===scope) return send(200,document,html);
    if(req.headers['x-room-preview']!=='1'||(req.headers['sec-fetch-site'] && req.headers['sec-fetch-site']!=='same-origin'))
      return send(403);
    lastSeen=Date.now();
    try {
      // Coalesce concurrent views; never save a snapshot or a credential to disk.
      request??=Promise.resolve().then(snapshot).finally(()=>{request=undefined});
      const value=await request;
      if(expired()||!credential) return send(410);
      return send(200,JSON.stringify(value),json);
    }catch(error){
      if (error instanceof AccessEnded) {
        credential=null; launch=null;
        return send(403);
      }
      return send(503);
    }
  });
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(port,host,resolve);
  });
  origin='http://'+host+':'+server.address().port;
  const stop=()=>{
    launch=null; credential=null;
    clearInterval(check);
    server.close();
    server.closeAllConnections();
  };
  const check=setInterval(()=>{if(expired()||!credential)stop()},30000);
  check.unref();
  return {start:origin+launch,url:origin+scope,stop,expires};
}
