# Preview links

**In short.** A preview link lets a browser see a server running in an instance, without your API key. For an `<iframe>` on your own site, use an embed link. A link works like a password, so keep it out of logs and away from the model. Only make links for your app's own ports: a link to the terminal on port 7681 is a shell in the instance.

## Three kinds of link

A server in an instance is reachable at `https://{id}-{port}.agent37.app`, but only with your API key, sent as the `X-Agent37-Key` header. A browser can't carry the key, and must never get it. Agent37 offers three ways to let a browser in.

| Kind | How | Use it for |
| --- | --- | --- |
| Embed link | `POST /v1/instances/{id}/signed-url` with `{ port, ttl_seconds, embed: true }` | An `<iframe>` on your own site. The secret is in the hostname (`{id}-{port}-{secret}.agent37.app`), so every request the page makes carries it. |
| Signed link | the same, without `embed` | A link opened in its own tab. The `?a37_token=` becomes a cookie on first visit. |
| Public port | `POST /v1/instances/{id}/public-ports` with `{ port }` | A page anyone may open, for as long as the port is public. |

## Why embed links for previews

A signed link relies on a cookie marked `SameSite=Lax`. A browser does not send such a cookie from inside an iframe on another site. So the first page loads, and then its scripts, styles and API calls get `401`.

An embed link has nothing to send, because the secret is the hostname.

## Reuse one link

A new link is a new hostname. To a browser, a new hostname is a new origin (a separate website): the iframe reloads, and the app's cookies and localStorage start empty. So keep one link per instance and port, and reuse it.

`Agent37Instance.url()` does this. It asks for a new link only when the old one is at half its life (`ttlSeconds`, default one hour), so a page always starts with time left.

## Where the link is kept

By default the link is kept in the memory of the `Agent37Instance` object. That is enough for one long-lived server process.

If you build an `Agent37Instance` per request, or run several server processes, pass `urlStore`. It is anything with `get(key)` and `set(key, link)`, backed by your database or Redis. The links are secrets, so store them like one.

```ts
const box = new Agent37Instance({ id: row.instanceId, urlStore: {
  get: key => redis.get(`preview:${key}`).then(v => v ? JSON.parse(v) : undefined),
  set: (key, link) => redis.set(`preview:${key}`, JSON.stringify(link), { PXAT: link.expiresAt }),
} });
```

## How long a link should live

A link can't be revoked, and the app's own scripts can read their hostname. So shorter is safer. The cost: a tab left open past the link's life stops loading new files until it's reloaded with a fresh link.

## A preview wakes a sleeping instance

Opening a preview link of a sleeping instance wakes it (`auto_wake` is on by default). The same server process as before the sleep answers.

A stopped instance does not wake this way. A link to it answers `502 container_unreachable` until you start it. So let idle projects sleep, not stop.

## A link is a password

Anyone with the link gets in until it expires, and Agent37 can't revoke it earlier. So:

- Keep it out of logs. `maskSecret()` turns `https://ab12-5173-k3y.agent37.app/` into `https://ab12-5173-••••••••.agent37.app/`.
- Keep it away from the model. Give your UI `link.url` and the model only `link.maskedUrl`, so the secret never ends up in the chat history, a trace or a log of model calls. The example tool `open_preview` (examples/tools) does this with an `onPreview` callback.
- Pick the shortest lifetime your UI can live with.

A link's secret only opens the port it was made for.

## Link only your app's ports

An image can run its own services, and Agent37's edge (the servers between the internet and your instance) can reach them. Per Agent37's urls page:

| Template | Ports |
| --- | --- |
| `agent37-base` | 7681 (terminal); no default port |
| hermes | 9119 (dashboard), 7681 (terminal), 8080 (file browser) |
| openclaw | 18789 (dashboard), 7681, 8080 |
| claude-code, codex, grok, opencode, pi | 7681, 8080; no dashboard |
| n8n | 5678 only |

Agent images also run Agent37's gateway on 3737. These services have no login of their own (checked on the Hermes image, see [custom templates](custom-templates.md#what-an-agent-image-runs-on-its-own)), so the signed link is their only gate.

So the safe rule is an allowlist (name what is allowed), not a blocklist:

- `Agent37Instance` takes `allowPorts`: a list (`[5173, 3000]`) or a check, such as "a process of mine serves this port" (`processStatus`).
- `Agent37Sandbox` takes `allowPorts` too (a list only) for `getPortUrl`, and passes it on to `sandbox.instance`.
- The example tools link only ports their `start_server` started, and refuse any other port even when something answers there.

## Never expose port 7681

`agent37-base` and the agent images (n8n aside) run a browser terminal on port 7681: `ttyd -W`, a writable bash as the default user. Whoever holds a link to it has a shell in the instance.

Agent37's templates repository shows the terminal is there on purpose (`AGENT37_TERMINAL_PORT`), and Agent37 will make a signed link for it if asked. So the refusal has to be yours. The client in this repo refuses to make a link for 7681, 22022 (SSH), 22023 (the dashboard terminal) or 3737 before any request is made, whatever `allowPorts` says:

```ts
export const BLOCKED_PORTS = new Set([3737, 7681, 22022, 22023]);
```

If you build your own template without the terminal (see [custom templates](custom-templates.md)), the port is free, but keep it blocked unless you need it.

## Why port 3737 is blocked

3737 is the instance's own API port. On agent images, Agent37's gateway runs there, and its file routes have no lock of their own. Where you run the kit's file server, that is what listens there.

`https://{id}.agent37.app` reaches this port only with the API key. A signed link does not need the key: it opens whatever runs on its port, 3737 included (confirmed by Agent37). Their advice is the rule this client follows: if your users or agents can choose the port, only allow the ports your own app serves.

## What the edge changes

Agent37's edge replaces your app's `Content-Security-Policy` header (the rules a page gives the browser) with `frame-ancestors *`, so any site can frame a preview. Other headers pass through. Don't rely on your app's CSP in a preview.

## Dev servers behind a link

Vite refuses hostnames it doesn't know, and limits which other sites may call it (CORS). In `vite.config.js`:

```js
server: { host: '0.0.0.0', port: 5173, strictPort: true, allowedHosts: ['.agent37.app'], cors: { origin: '*' }, hmr: { timeout: 86400000 } }
```

`hmr.timeout` matters for cost. It belongs to Vite's live reload (HMR): the page pings its server every 30 s, and that traffic keeps the instance awake as long as a tab is open. A day is the longest timer that works (Infinity doesn't).

## Measured

- **Embed hosts:** every path and a `POST` on an embed host reach the app.
- **Wake by preview (Vite + React app):** awake, the page and a module answered in 1.2 s. Asleep, the first hit woke the instance and both answered 200 in 1.1-7 s across runs, served by the same Vite process as before the nap, and the instance was `running` again.
- **Stopped instance (2026-12-25):** a link to it answers `502 container_unreachable`. The bare `{id}-{port}` host without a key answers 401.
- **Secret bound to its port:** the secret for port 3000 does not open port 7681.
