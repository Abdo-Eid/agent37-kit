# Custom templates

An AI builder repeats the same setup on every new project: install pnpm, pull a framework's starter, warm a package cache. A template of your own does that once, in the image, and also lets you decide what runs in the instance: no browser terminal, a second user for untrusted code.

Everything here is from Agent37's [templates docs](https://www.agent37.com/docs/agents-api/templates.md), the public [agent37-platform/templates](https://github.com/agent37-platform/templates) repository, and test builds we made and deleted on 2026-12-24.

## Building one

Agent37 builds the image for you from a folder with a `Dockerfile`; no local Docker or registry needed.

```bash
npx agent37 templates build templates/builder --name my-builder
```

Or through the API:

1. `POST /v1/template-builds` with `{ name, size_bytes }` returns an `id` and an `upload_url`.
2. `PUT` the gzipped tar of the folder (Dockerfile at its root) to `upload_url`.
3. `POST /v1/template-builds/{id}/start`.
4. Poll `GET /v1/template-builds/{id}`: `building`, then `ingesting`, then `succeeded` or `failed`. Polling the finished build is what registers the template (otherwise a sweep does within about five minutes).

Things that surprised us:

- The whole folder is uploaded, a stray `.env` included, and `COPY . .` bakes it into the image. Add a `.dockerignore`.
- A build can't be cancelled, and Ctrl-C in the CLI doesn't stop it. Deleting the template while a build runs doesn't stop that build from registering the template again when it finishes.
- Our small template built in about 140 s. Builds are free while the workspace wallet has a balance; the context may be up to 1 GB gzipped and the image up to 15 GB.

Create instances with `template: 'my-builder'`, or pin a revision with `'my-builder@2'`. Every successful build is a new revision, and existing instances keep theirs until you move them with `instance.update()` (`POST /v1/instances/{id}/update`, [docs](https://www.agent37.com/docs/agents-api/instances/update.md)), which replaces the OS layer and keeps the home folder. From code, `api.buildTemplate({ name, context: await packFolder('templates/builder') })` does the whole cloud build and returns the template.

## What to build FROM

| FROM | File API `/v1/files` | Boot hooks | Terminal on 7681 | Notes |
| --- | --- | --- | --- | --- |
| `ghcr.io/agent37-platform/base:<date>` (the `agent37-base` image) | no | yes, with its entrypoint | yes, with its entrypoint | Node 24, Python 3, git, ripgrep, uv, build tools. Public on GHCR. |
| the same, with your own entrypoint (`templates/builder`) | the kit's own file server (`fileApi: 'baked'`) | yes, if your entrypoint runs them | no | What we recommend for a builder. Measured below. |
| `ghcr.io/agent37-platform/hermes-base:<date>` (and the other agent `-base` images) | yes: Agent37's gateway on 3737. This is Agent37's supported way to get their file API on your own template (keep the entrypoint) | yes | **yes**, plus more (below) | Much larger: Hermes, Chromium, Playwright. Agent37 calls the gateway an example used in some templates, not their core offering, and its writes land in place ([gateway#46](https://github.com/agent37-platform/gateway/issues/46)). |
| any other linux/amd64 image (`node:24`, `python:3.14`) | no (we measured `502 container_unreachable`) | no | no | You get exactly what you install. The main process must stay running, so give it a long-running command or entrypoint (`node:24` by default opens a REPL and exits). Exec works; see the list below for what this repo's code needs. |

### What your image needs for this repo's code

Agent37's own images have all of it. On an image of your own, check:

| Feature | Needs |
| --- | --- |
| `exec`, `writeFile`, `readFile`, `Agent37Filesystem` | `sh`, GNU coreutils (`stat -c`, `base64 -w0`, `head -c`, `dd`, `mv -T`), GNU `find` (`-printf`), `gzip` |
| `editFile` | `node` |
| `downloadFolder` over exec | `tar` |
| `Agent37Sandbox.executeCommand` (timeouts, cancel) | `python3` |
| `startProcess` with a port | `curl`, `hostname -i`, `setsid` |
| `exec` with `timeoutSeconds` | `timeout` (coreutils) |
| fast `grep` in Mastra's tools | `rg` (ripgrep); without it Mastra reads files one by one |
| `restartOnBoot` | an entrypoint that runs `~/.agent37/hooks/post-restart.sh` |

### What an agent image runs on its own

Building on an agent image doesn't remove the terminal; it adds services. The Hermes image's entrypoint ([source](https://github.com/agent37-platform/templates/blob/main/images/b2b/hermes/entrypoint.sh)) starts, besides Hermes:

| Port | Service | Its own login |
| --- | --- | --- |
| 3737 | Agent37 gateway (chat API, file API) | none of its own: the edge asks for the API key at `https://{id}.agent37.app`, but a signed link skips it |
| 7681 | ttyd, a writable bash | none |
| 8080 | FileBrowser, read and write on the home folder (`--auth.method noauth`) | none |
| 9119 | Hermes dashboard (relayed from loopback) | none |

A preview link to any of them hands out that service, so if you use an agent image anyway, set `allowPorts` to your app's ports ([link only your app's ports](preview-links.md#link-only-your-apps-ports)). For an AI builder whose model runs on your server, an agent image is mostly weight you don't need: build on the base image or plain Node instead, and use Agent37 for the instances, networking, links and sleep.

## The builder template (`templates/builder`)

It starts FROM Agent37's base image, keeps tini as process 1, and replaces the entrypoint with one that runs Agent37's two documented hooks the same way the base image does and then waits instead of starting the terminal. An instance of it, measured:

- **Terminal:** nothing listens on 7681, so there's no terminal to leak.
- **File API:** the kit's file server, baked in at `/usr/local/lib/agent37-kit/file-server.cjs` and started by the entrypoint on 3737 before the hooks, with paths kept under `/home/node`. Use the template with `fileApi: 'baked'`. Measured on a cloud build: up from boot, also on an instance that doesn't use it, where `runner` could neither claim it nor write a claim. After `setupFileApi()` it took its secret, and `runner` could neither read the secret, nor call the server unsigned, nor replace the secret.
- **Boot hook:** works. A server started with `startProcess(..., { restartOnBoot: true })` came back with a new process after a stop and start.
- **Second user:** `runner` exists, and it gets `Permission denied` on `/proc/1/environ`, so code run as it can't read the platform tokens there. The default `node` user still can. Start it with a clean environment ([the recipe](untrusted-code.md#code-you-dont-trust-at-all)).
- **Start-up:** the first create from the new template reached `running` in 5.5 s, against 1.5-2 s for `agent37-base`.

## Nothing under /home/node survives into the instance

The instance's own disk is mounted over `/home/node` at runtime, so whatever the image put there is hidden. We saw two consequences:

- `npm install -g` in the Dockerfile installed pnpm into `~/.npm-global` (the base image sets `NPM_CONFIG_PREFIX` there), and pnpm was missing in the instance. Install global tools with `NPM_CONFIG_PREFIX=/usr/local npm install -g …`, or anywhere outside the home folder. (We fixed `templates/builder` this way but deleted the test template before verifying the second build.)
- `~/.agent37/hooks` doesn't exist in a new instance, so hooks can't ship in the image under home. Write them at runtime, as `startProcess` does, or have your entrypoint read them from a path outside home.

The same applies to anything a project should start with (a cached `node_modules`, a starter app): put it under `/opt` in the image and copy it into the project folder when you create the project.

## Moving existing instances to a new revision

1. Build the new revision under the same name.
2. Find the instances behind it and update them at a quiet moment (processes stop):

   ```ts
   const { revision } = await api.template('my-builder');
   for (const info of await api.list({ metadata: { app: 'builder' } })) {
     if (info.template === 'my-builder' && info.template_revision !== revision) {
       await new Agent37Instance({ api, id: info.id }).update(); // waits until it runs again
     }
   }
   ```
3. `post-image-update.sh` runs on the first boot of the new image and `post-restart.sh` on every boot, so processes started with `restartOnBoot` come back. The live test checks this: a file in the home folder stays, a file in `/tmp` is gone, and the server answers again.
