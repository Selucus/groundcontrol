const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * "Starting blog…" page served while a stopped project boots (§9). It polls a
 * status endpoint on the same host (Caddy routes it to core while the project
 * is down) and reloads once the dev server answers.
 */
export function wakePage(id: string, mode: "starting" | "stopped" = "starting"): string {
  const name = esc(id);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${mode === "stopped" ? `${name} (stopped)` : `Starting ${name}…`}</title>
<style>
:root{--bg:#fafafa;--fg:#18181b;--muted:#71717a;--panel:#f4f4f5;--border:#e4e4e7;--accent:#4f6bed;--err:#dc2626}
@media (prefers-color-scheme:dark){:root{--bg:#0c0c0e;--fg:#e4e4e7;--muted:#8b8b93;--panel:#151518;--border:#26262b;--accent:#7c93ff;--err:#f87171}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Inter",system-ui,sans-serif;display:flex;justify-content:center;padding:12vh 16px}
main{width:min(720px,100%)}h1{font-size:18px;font-weight:600;margin:0 0 4px;display:flex;align-items:center;gap:10px}
p{color:var(--muted);margin:0 0 16px}.spin{width:14px;height:14px;border:2px solid var(--border);border-top-color:var(--accent);border-radius:50%;animation:s .8s linear infinite}
@keyframes s{to{transform:rotate(360deg)}}pre{background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:12px;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;max-height:50vh;overflow:auto;white-space:pre-wrap;word-break:break-all;margin:0}
button{font:inherit;background:var(--accent);color:#fff;border:0;border-radius:6px;padding:6px 14px;cursor:pointer;margin-top:12px}.err{color:var(--err)}.hidden{display:none}
</style></head><body><main>
<h1><span class="spin${mode === "stopped" ? " hidden" : ""}" id="spin"></span><span id="title">${mode === "stopped" ? `${name} is stopped` : `Starting ${name}…`}</span></h1>
<p id="sub">${mode === "stopped" ? "It was stopped on purpose, so visiting it doesn't start it automatically." : "Ground Control is starting this project. The page will reload when it's ready."}</p>
<pre id="log"${mode === "stopped" ? ' class="hidden"' : ""}>waiting for output…</pre>
<button id="retry" class="${mode === "stopped" ? "" : "hidden"}" onclick="location.href=location.pathname+'?${mode === "stopped" ? "__gc_start" : "__gc_retry"}=1'">${mode === "stopped" ? `Start ${name}` : "Retry"}</button>
</main>
<script>
(function(){
  var done=${mode === "stopped" ? "true" : "false"}, fails=0;
  function poll(){
    if(done) return;
    fetch('/__groundcontrol/status',{cache:'no-store'}).then(function(r){
      var ct=r.headers.get('content-type')||'';
      if(ct.indexOf('application/json')<0){ready();return null}
      return r.json();
    }).then(function(s){
      if(!s) return;
      fails=0;
      if(s.lines&&s.lines.length){var el=document.getElementById('log');el.textContent=s.lines.join('\\n');el.scrollTop=el.scrollHeight}
      if(s.status==='running'){ready();return}
      if(s.status==='restarting'||(s.restarts>0&&s.status==='starting')){document.getElementById('title').textContent='${name} crashed, retrying ('+Math.max(1,s.restarts)+'/5)…';document.getElementById('sub').textContent='Exited'+(s.exitCode!=null?' with code '+s.exitCode:'')+'. Output from the latest attempt:'}
      if(s.status==='crashed'||s.status==='unhealthy'||(s.status==='stopped'&&s.error)){fail(s.error||('${name} '+s.status));return}
      setTimeout(poll,700);
    }).catch(function(){ if(++fails>20){fail('Lost contact with Ground Control')} else setTimeout(poll,1000) });
  }
  function ready(){done=true;document.getElementById('title').textContent='${name} is ready';setTimeout(function(){location.replace(location.href.replace(/[?&]__gc_(retry|start)=1/,''))},300)}
  function fail(msg){done=true;document.getElementById('spin').className='hidden';var t=document.getElementById('title');t.textContent='${name} failed to start';t.className='err';document.getElementById('sub').textContent=msg;document.getElementById('retry').className=''}
  poll();
})();
</script></body></html>`;
}
