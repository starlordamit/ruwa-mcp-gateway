import { escapeHtml } from "./util.js";

export interface LoginPageData {
  clientName?: string;
  scope: string[];
  redirectUri: string;
  fields: Record<string, string>;
  error?: string;
}

const STYLE = [
  "body{font-family:system-ui,-apple-system,sans-serif;background:#0f1115;color:#e8eaf0;margin:0;padding:40px 16px}",
  ".card{max-width:480px;margin:0 auto;background:#181b22;border:1px solid #2a2f3a;border-radius:12px;padding:28px}",
  "h1{font-size:20px;margin:0 0 8px}",
  "p{color:#aab0be;font-size:14px;line-height:1.5}",
  "code{color:#ffd479;word-break:break-all}",
  "ul{padding-left:20px;color:#aab0be;font-size:14px}",
  "label{display:block;font-size:14px;margin:18px 0 6px}",
  "input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #2a2f3a;background:#0f1115;color:#fff;font-size:16px}",
  ".row{display:flex;gap:10px;margin-top:20px}",
  "button{flex:1;padding:11px;border:0;border-radius:8px;font-size:15px;cursor:pointer}",
  ".ok{background:#4f8cff;color:#fff}",
  ".no{background:#2a2f3a;color:#e8eaf0}",
  ".err{background:#3a1d22;border:1px solid #7a2e35;color:#ffb3ba;border-radius:8px;padding:10px 12px;font-size:14px}",
].join("\n");

/** Server-rendered login + consent page. Every reflected value is escaped. */
export function loginPage(d: LoginPageData): string {
  const hidden = Object.entries(d.fields)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join("\n    ");
  const scopes = d.scope.map((s) => `<li><code>${escapeHtml(s)}</code></li>`).join("\n      ");
  const who = d.clientName ? escapeHtml(d.clientName) : "An MCP client";
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize ruwa MCP gateway</title><style>${STYLE}</style></head>
<body><div class="card">
<h1>Authorize WhatsApp access?</h1>
<p>${who} is asking to connect to the ruwa MCP gateway. If you approve, it will be able to use your WhatsApp account through this gateway until you revoke access.</p>
<p>It will connect to: <code>${escapeHtml(d.redirectUri)}</code></p>
<p>Permissions requested:</p>
<ul>
      ${scopes}
    </ul>
${d.error ? `<p class="err">${escapeHtml(d.error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
    ${hidden}
    <label for="password">Gateway password</label>
    <input id="password" type="password" name="password" required autofocus autocomplete="current-password">
    <div class="row">
      <button class="ok" type="submit" name="decision" value="approve">Approve</button>
      <button class="no" type="submit" name="decision" value="deny">Deny</button>
    </div>
</form>
<p>Single-user gateway: only the owner knows this password. Approving here does not share the password or the ruwa API token with the client.</p>
</div></body></html>`;
}

export function errorPage(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></div></body></html>`;
}
