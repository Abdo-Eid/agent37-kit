# Custom templates

**In short.** A template is the image an instance starts from, and you can build your own from a `Dockerfile`: Agent37 does the build in its cloud. It saves repeating the same setup on every project and lets you decide what runs in the instance. For an AI app builder we recommend starting from Agent37's base image with your own entrypoint (the program the image runs at boot), as `templates/builder` does. Nothing your image puts under `/home/node` reaches the instance.

## Why build your own

An AI builder repeats the same setup on every new project: install pnpm, pull a framework's starter, warm a package cache. A template of your own does that once, in the image. It also lets you decide what runs in the instance: no browser terminal, a second user for untrusted code.

Baking the kit's scripts into an image saves little, though. Each call sends only about 1-5 KB of script (an edit 3.7 KB, starting a server 5.3 KB, listing servers 1.4 KB, measured 2026-12-25), and a round trip costs 0.25-0.9 s whatever its size. The real wins of a custom image are a warm package cache and the right tools, no web terminal on 7681, a second user, and the file server running from boot.

## Building one

Agent37 builds the image for you from a folder with a `Dockerfile`. You need no local Docker and no registry.

```bash
npx agent37 templates build templates/builder --name my-builder
```

Or through the API:

1. `POST /v1/template-builds` with `{ name, size_bytes }` returns an `id` and an `upload_url`.
2. `PUT` the gzipped tar of the folder (Dockerfile at its root) to `upload_url`.
3. `POST /v1/template-builds/{id}/start`.
4. Poll `GET /v1/template-builds/{id}`: `building`, then `ingesting`, then `succeeded` or `failed`. Polling the finished build is what registers the template (otherwise a sweep does within about five minutes).

From code, one call does the whole cloud build and returns the template:

```ts
const template = await api.buildTemplate({ name: 'my-builder', context: await packFolder('templates/builder') });
```

Things that surprised us:

- The whole folder is uploaded, a stray `.env` included, and `COPY . .` bakes it into the image. Add a `.dockerignore`.
- A build can't be cancelled, and Ctrl-C in the CLI doesn't stop it.
- Deleting the template while a build runs doesn't stop that build from registering the template again when it finishes.

Builds are free while the workspace wallet has a balance. The context (the folder you upload) may be up to 1 GB gzipped and the image up to 15 GB.

### Revisions

Create instances with `template: 'my-builder'`, or pin a revision with `'my-builder@2'`. Every successful build is a new revision. Existing instances keep theirs until you move them with `instance.update()` (`POST /v1/instances/{id}/update`, [docs](https://www.agent37.com/docs/agents-api/instances/update.md)), which replaces the OS layer and keeps the home folder.

## What to build FROM

| FROM | File API `/v1/files` | Boot hooks | Terminal on 7681 |
| --- | --- | --- | --- |
| `ghcr.io/agent37-platform/base:<date>` (the `agent37-base` image) | no | yes, with its entrypoint | yes, with its entrypoint |
| the same, with your own entrypoint (`templates/builder`) | the kit's own file server (`files: fileServer({ mode: 'baked' })`) | yes, if your entrypoint runs them | no |
| `ghcr.io/agent37-platform/hermes-base:<date>` (and the other agent `-base` images) | yes: Agent37's gateway on 3737 | yes | **yes**, plus more (below) |
| any other linux/amd64 image (`node:24`, `python:3.14`) | no (`502 container_unreachable`) | no | no |

**The base image** has Node 24, Python 3, git, ripgrep, uv and build tools. It is public on GHCR (GitHub's container registry).

**The base image with your own entrypoint** is what we recommend for a builder.

**An agent image** is Agent37's supported way to get their file API on your own template (keep the entrypoint). It is much larger, with Hermes, Chromium and Playwright. Agent37 calls the gateway an example used in some templates, not their core offering, and its writes land in place, straight onto the target file ([gateway#46](https://github.com/agent37-platform/gateway/issues/46)).

**Any other image** gives you exactly what you install. The main process must stay running, so give it a long-running command or entrypoint (`node:24` by default opens a REPL, an interactive prompt, and exits). Exec works; the next section lists what this repo's code needs.

### What your image needs for this repo's code

Agent37's own images have all of it. On an image of your own, check:

| Feature | Needs |
| --- | --- |
| `exec`, `writeFile`, `readFile`, `Agent37Filesystem` | `sh`, GNU coreutils (`stat -c`, `base64 -w0`, `head -c`, `dd`, `mv -T`), GNU `find` (`-printf`), `gzip` |
| `editFile` | `node` |
| `downloadFolder` over exec | `tar` |
| `Agent37Sandbox.executeCommand` (timeouts, cancel) | `python3` |
| `startProcess` | `setsid`, `nohup`; with a port also `curl` and `hostname -i` |
| `listServers()` | `ss` (from the iproute2 package) |
| jobs (`client/jobs.ts`) | `setsid`, `nohup`, `base64`; `ss` for the port hand-off |
| `exec` with `timeoutSeconds` | `timeout` (coreutils) |
| fast `grep` in Mastra's tools | `rg` (ripgrep); without it Mastra reads files one by one |
| `restartOnBoot` | an entrypoint that runs `~/.agent37/hooks/post-restart.sh` |

`agent37-base` has `ss`. It does not have `ps`.

### What an agent image runs on its own

Building on an agent image doesn't remove the terminal; it adds services. The Hermes image's entrypoint ([source](https://github.com/agent37-platform/templates/blob/main/images/b2b/hermes/entrypoint.sh)) starts these besides Hermes:

| Port | Service | Its own login |
| --- | --- | --- |
| 3737 | Agent37 gateway (chat API, file API) | none of its own: the edge (Agent37's proxy in front of the instance) asks for the API key at `https://{id}.agent37.app`, but a signed link skips it |
| 7681 | ttyd, a writable bash | none |
| 8080 | FileBrowser, read and write on the home folder (`--auth.method noauth`) | none |
| 9119 | Hermes dashboard (relayed from loopback) | none |

A preview link to any of them hands out that service. So if you use an agent image anyway, set `allowPorts` to your app's ports ([link only your app's ports](preview-links.md#link-only-your-apps-ports)).

For an AI builder whose model runs on your server, an agent image is mostly weight you don't need. Build on the base image or plain Node instead, and use Agent37 for the instances, networking, links and sleep.

## The builder template (`templates/builder`)

It starts FROM Agent37's base image and keeps tini (a tiny program that cleans up leftover processes) as process 1. It replaces the entrypoint with one that runs Agent37's two documented boot hooks (scripts in the home folder) the same way the base image does, then waits instead of starting the terminal. What you get:

- **Terminal:** nothing listens on 7681, so there's no terminal to leak.
- **File API:** the kit's file server is baked in at `/usr/local/lib/agent37-kit/file-server.cjs`. The entrypoint starts it on 3737 before the hooks, with paths kept under `/home/node`.
- **Boot hook:** works, so named processes started with `restartOnBoot` come back.
- **Second user:** `runner` exists and can't read the platform tokens in `/proc/1/environ`. The default `node` user still can. Start `runner` with a clean environment ([the recipe](untrusted-code.md#code-you-dont-trust-at-all)).

Use the template with the file server in `baked` mode. It needs `secret` or `AGENT37_KIT_FILE_MASTER` in your server's environment ([files](files-without-a-file-api.md)):

```ts
const box = await Agent37Instance.create({ template: 'my-builder', files: fileServer({ mode: 'baked' }) });
```

## Nothing under /home/node survives into the instance

The instance's own disk is mounted over `/home/node` at runtime, so whatever the image put there is hidden. We saw two consequences.

**Global tools go missing.** `npm install -g` in the Dockerfile installed pnpm into `~/.npm-global` (the base image sets `NPM_CONFIG_PREFIX` there), and pnpm was missing in the instance. Install global tools outside the home folder, for example:

```dockerfile
RUN NPM_CONFIG_PREFIX=/usr/local npm install -g pnpm@10
```

We fixed `templates/builder` this way but deleted the test template before verifying the second build.

**Hooks can't ship in the image under home.** `~/.agent37/hooks` doesn't exist in a new instance. Write hooks at runtime, as `startProcess` does, or have your entrypoint read them from a path outside home.

The same applies to anything a project should start with (a cached `node_modules`, a starter app). Put it under `/opt` in the image and copy it into the project folder when you create the project.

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
3. `post-image-update.sh` runs on the first boot of the new image and `post-restart.sh` on every boot, so processes started with `restartOnBoot` come back.

The live test checks this: a file in the home folder stays, a file in `/tmp` is gone, and the server answers again.

## Measured

Everything on this page is from Agent37's [templates docs](https://www.agent37.com/docs/agents-api/templates.md), the public [agent37-platform/templates](https://github.com/agent37-platform/templates) repository, and test builds we made and deleted on 2026-12-24, unless a date says otherwise.

- **Build time:** our small template built in about 140 s.
- **Any other image:** `/v1/files` answered `502 container_unreachable`.
- **Builder instance, file server (cloud build):** up from boot, also on an instance that doesn't use it, where `runner` could neither claim it nor write a claim. After `fileServerOf(box).setup()` it took its secret, and `runner` could neither read the secret, nor call the server unsigned, nor replace the secret.
- **Builder instance, boot hook:** a server started with `startProcess(..., { restartOnBoot: true })` came back with a new process after a stop and start.
- **Builder instance, second user:** `runner` got `Permission denied` on `/proc/1/environ`.
- **Start-up:** the first create from the new template reached `running` in 5.5 s, against 1.5-2 s for `agent37-base`.
