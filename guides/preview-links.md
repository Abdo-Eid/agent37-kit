# Preview links

A server in an instance is reachable at `https://{id}-{port}.agent37.app`, but only with your API key (`X-Agent37-Key`). A browser can't carry the key, and must never get it. Agent37 offers three ways to let a browser in.

| Kind | How | Use it for |
| --- | --- | --- |
| Embed link | `POST /v1/instances/{id}/signed-url` with `{ port, ttl_seconds, embed: true }` | An `<iframe>` on your own site. The secret is in the hostname (`{id}-{port}-{secret}.agent37.app`), so every request the page makes carries it. |
| Signed link | the same, without `embed` | A link opened in its own tab. The `?a37_token=` becomes a cookie on first visit. |
| Public port | `POST /v1/instances/{id}/public-ports` with `{ port }` | A page anyone may open, for as long as the port is public. |

## Why embed links for previews

A signed link's cookie is `SameSite=Lax`. A browser does not send a Lax cookie from inside an iframe on another site, so the first page loads and its scripts, styles and API calls get `401`. An embed link has nothing to send: the secret is the host. We checked that every path and a `POST` on an embed host reach the app.

A new link is a new hostname, and a new hostname is a new origin: the iframe reloads, and the app's cookies and localStorage start empty. So keep one link per instance and port, and reuse it. `Agent37Instance.url()` asks for a new one only at half its life (`ttlSeconds`, default one hour), so a page always starts with time left.

Where you keep it matters on a platform. The default store is the `Agent37Instance` object's memory, which is enough for one long-lived server process. If you build an `Agent37Instance` per request, or run several server processes, pass `urlStore`: anything with `get(key)` and `set(key, link)`, backed by your database or Redis. The links are secrets; store them like one.

```ts
const box = new Agent37Instance({ id: row.instanceId, urlStore: {
  get: key => redis.get(`preview:${key}`).then(v => v ? JSON.parse(v) : undefined),
  set: (key, link) => redis.set(`preview:${key}`, JSON.stringify(link), { PXAT: link.expiresAt }),
} });
```

The lifetime is a trade-off: a link can't be revoked, and the app's own scripts can read their hostname, so shorter is safer, but a tab left open past the link's life stops loading new files until it's reloaded with a fresh link.

## A preview wakes a sleeping instance

Opening a preview link of a sleeping instance wakes it (`auto_wake` is on by default). Measured with a Vite + React app: awake, the page and a module answered in 1.2 s; asleep, the first hit woke the instance and both answered 200 in 1.1-7 s across runs, served by the same Vite process as before the nap, and the instance was `running` again. A stopped instance does not wake this way; a link to it answers `502 container_unreachable` until you start it (measured 2026-12-25; the bare `{id}-{port}` host without a key answers 401). So let idle projects sleep, not stop.

## A link is a password

Anyone with the link gets in until it expires, and Agent37 can't revoke it earlier. So:

- Keep it out of logs. `maskSecret()` turns `https://ab12-5173-k3y.agent37.app/` into `https://ab12-5173-••••••••.agent37.app/`.
- Keep it away from the model. Give your UI `link.url` and the model only `link.maskedUrl`, so the secret never ends up in the chat history, a trace or a log of model calls. The example tool `open_preview` (examples/tools) does this with an `onPreview` callback.
- Pick the shortest lifetime your UI can live with.

A link's secret is bound to its port: we checked that the secret for port 3000 does not open port 7681.

## Link only your app's ports

An image can run its own services behind the edge. Per Agent37's urls page:

| Template | Ports |
| --- | --- |
| `agent37-base` | 7681 (terminal); no default port |
| hermes | 9119 (dashboard), 7681 (terminal), 8080 (file browser) |
| openclaw | 18789 (dashboard), 7681, 8080 |
| claude-code, codex, grok, opencode, pi | 7681, 8080; no dashboard |
| n8n | 5678 only |

Agent images also run Agent37's gateway on 3737. These services have no login of their own (checked on the Hermes image, see [custom templates](custom-templates.md#what-an-agent-image-runs-on-its-own)), so the signed link is their only gate. So the safe rule is an allowlist, not a blocklist:

- `Agent37Instance` takes `allowPorts`: a list (`[5173, 3000]`) or a check, such as "a process of mine serves this port" (`processStatus`).
- `Agent37Sandbox` takes `allowPorts` too (a list only) for `getPortUrl`, and passes it on to `sandbox.instance`.
- The example tools link only ports their `start_server` started, and refuse any other port even when something answers there.

## Never expose port 7681

`agent37-base` and the agent images (n8n aside) run a browser terminal on port 7681: `ttyd -W`, a writable bash as the default user. Agent37's templates repository shows this is on purpose (`AGENT37_TERMINAL_PORT`), and Agent37 will make a signed link for it if asked. Whoever holds that link has a shell in the instance. The client in this repo refuses to make a link for 7681, 22022 (SSH), 22023 (the dashboard terminal) or 3737 before any request is made, whatever `allowPorts` says:

```ts
export const BLOCKED_PORTS = new Set([3737, 7681, 22022, 22023]);
```

3737 is the instance's own API port: Agent37's gateway on agent images, whose file routes have no lock of their own, or the kit's file server where you run one. `https://{id}.agent37.app` reaches it only with the API key, but a signed link opens whatever runs on its port, 3737 included (confirmed by Agent37). Their advice is the rule this client follows: if your users or agents can choose the port, only allow the ports your own app serves.

If you build your own template without the terminal (see [custom templates](custom-templates.md)), the port is free, but keep it blocked unless you need it.

## What the edge changes

Agent37's edge replaces your app's `Content-Security-Policy` header with `frame-ancestors *`, so any site can frame a preview. Other headers pass through. Don't rely on your app's CSP in a preview.

## Dev servers behind a link

Vite refuses hosts it doesn't know and limits CORS. In `vite.config.js`:

```js
server: { host: '0.0.0.0', port: 5173, strictPort: true, allowedHosts: ['.agent37.app'], cors: { origin: '*' }, hmr: { timeout: 86400000 } }
```

`hmr.timeout` matters for cost: Vite's page pings its server every 30 s, and that traffic keeps the instance awake as long as a tab is open. A day is the longest timer that works (Infinity doesn't).
