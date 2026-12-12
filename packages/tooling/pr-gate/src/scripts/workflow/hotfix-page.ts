/** Standalone recovery page. No server, config loader, designer or reviewer is needed to open it. */
export class HotfixPage {
    render(context: string, diff: string, command: string): string {
        const continuation = String.fromCharCode(92);
        return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Emergency hotfix</title>
<style>
:root{color-scheme:light dark;--bg:#ffffff;--fg:#1d2129;--soft:#f6f7f9;--line:#e2e5ea;--accent:#2f5cff}
@media(prefers-color-scheme:dark){:root{--bg:#14171c;--fg:#e7eaf0;--soft:#1b1f26;--line:#2a2f38;--accent:#7f9bff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
main{max-width:1000px;margin:auto;padding:24px}section{border:1px solid var(--line);padding:20px;margin:20px 0;border-radius:6px}
pre{background:var(--soft);padding:12px;white-space:pre-wrap;overflow-wrap:anywhere}label{display:block;margin-top:16px}
input,textarea,button{font:inherit;padding:10px;width:100%;border:1px solid var(--line);border-radius:4px;background:var(--soft);color:var(--fg)}
button{margin-top:20px;background:var(--accent);color:white;cursor:pointer}input[type=checkbox]{width:auto}a{color:var(--accent)}
</style><main><h1>Emergency HOTFIX</h1><p>One repository. One committed diff. Independent review after delivery.</p>
<section><h2>Selected scope</h2><pre id="scope">${this.escape(context)}</pre>
<details><summary>Inspect the complete diff</summary><pre>${this.escape(diff)}</pre></details></section>
<section><h2>Designers OFF · PR reviewers OFF</h2>
<p>The existing hotfix route keeps build and test checks. Use it when those checks work:</p>
<pre>${this.escape(command)}</pre>
<p>The emergency action below skips ALL normal gates: design, reviewer, build, config, publication and merge checks.
Skipped means SKIPPED, never green. Repository permissions and fast-forward protection still apply.</p>
<form id="authorize"><label for="operator">Operator authorizing this exact scope</label><input id="operator" required>
<label for="reason">Emergency reason</label><textarea id="reason" required></textarea>
<label><input type="checkbox" required> I authorize delivery of this exact diff with all normal gates skipped.</label>
<button>Authorize this hotfix · download authorization</button></form>
<pre id="next" role="status" hidden>${this.escape(command)} ${continuation}
  --emergency deliver ${continuation}
  --authorization /path/to/hotfix-authorization.json</pre></section>
<section><h2>Restore and review after delivery</h2>
<p>Record verified delivery, restore the scoped action, then complete an independently approved follow-up PR.
The CLI keeps this work pending until the follow-up has merged. Normal client configuration is never changed.</p>
<pre>${this.escape(command)} --emergency restore ${continuation}
  --authorization /path/to/hotfix-authorization.json ${continuation}
  --delivery https://incident.example/verified ${continuation}
  --follow-up https://github.com/owner/repo/pull/124

${this.escape(command)} --emergency complete ${continuation}
  --authorization /path/to/hotfix-authorization.json</pre>
</section></main><script>
const scope=JSON.parse(document.getElementById('scope').textContent);
document.getElementById('authorize').onsubmit=function(event){event.preventDefault();
const authorization={...scope,action:'deliver-all-normal-gates-skipped',operator:document.getElementById('operator').value,
reason:document.getElementById('reason').value,authorizedAt:new Date().toISOString()};
const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(authorization,null,2)],{type:'application/json'}));
a.download='hotfix-authorization.json';a.click();URL.revokeObjectURL(a.href);
document.getElementById('next').hidden=false;};
</script></html>`;
    }

    private escape(value: string): string {
        return value
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }
}
