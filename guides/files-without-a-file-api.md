# Files without a file API

**In short.** By default, every file operation in this repo is a shell command sent through exec, Agent37's call for running a command on an instance. That works on every image with GNU coreutils, and it gives one code path for every template. A write lands whole, and an edit sends only the change. For big files you can add [the kit's file server](#when-files-outgrow-exec-the-kits-file-server), which keeps exec as the fallback.

## Why exec

Agent37's agent templates (Hermes and the other agent images) serve a file API at `https://{id}.agent37.app/v1/files`. `agent37-base` and templates built from your own image don't: they answer `502 container_unreachable` there.

## Writing: stage, then rename

A write sends the content as base64 in pieces of 448 KiB. Each piece is about 600 KB after base64, under the 1 MB request cap.

1. The first request creates a hidden file beside the target (`.agent37-<uuid>`, mode 600, failing if it already exists) and appends the first piece.
2. Each next request appends one piece.
3. The last request moves this staged file over the target with `mv -fT`.

A rename happens in one instant. So a dev server, a `cat` or a preview never sees half a file, and a failed piece never replaces a good file. On any failure the staged file is removed.

The last step also follows a symlink to its target (like `fs.writeFile`). It copies the old file's mode, so a script stays executable.

Base64 matters because file content never touches shell quoting. Quotes, backticks and `$` in code can't break the command. For the same reason, never send file content through a model's shell tool.

## Editing: send the change, not the file

`editFile` sends a small Node script plus the edits in one request:

```ts
await box.editFile('src/App.jsx', [{ oldText: 'Hello', newText: 'Hi' }]);
```

The script runs in the instance. It finds every `oldText` in the file as it was before the call, and refuses a match that is missing, repeated or overlapping. It saves through the same stage-and-rename.

Only the edits cross the network, so the file's size doesn't matter. The error messages are written for a model to act on:

```text
Edit 2 of 2: the text to replace was not found in the file. Read the file again and copy the text exactly, including spaces and line breaks. Nothing was changed.
```

## Reading and listing (`Agent37Filesystem`)

`Agent37Filesystem` reads in 360 KiB chunks (`head -c`, then `dd skip=`), because base64 output must stay under the 512 KB stdout cap.

It lists a whole tree in one request with `find -printf`, gzipped and base64-encoded. It prunes `.git` and `node_modules` inside the instance.

## When files outgrow exec: the kit's file server

Exec costs a round trip per piece, plus base64. The kit can run its own small file server on the instance's port 3737. It then uses it for whole-file reads and writes and folder downloads, with exec as the fallback.

It is an add-on in `src/client/file-api.ts`:

```ts
import { fileServer } from './lib/agent37/client/file-api.js';

// Each instance's secret is derived from AGENT37_KIT_FILE_MASTER on your server.
const box = await Agent37Instance.create({ files: fileServer({ mode: 'install' }) });
await box.writeFile('assets/hero.png', png);   // one HTTPS request, staged and renamed like the exec path
const zip = await box.downloadFolder('.');     // the project as .tar.gz, without node_modules and .git
```

Leave `files` out for exec only. A copy without the server needs only the base files (see [take only what you need](../README.md#take-only-what-you-need)).

### The two modes

- `mode: 'install'` writes the server to `~/.agent37-kit/` and runs it as a process that comes back after a reboot.
- `mode: 'baked'` is for an image that starts the server itself, as `templates/builder` does.

### Setup and status

`create()` and `fork()` set the server up for you. For an instance made before, call `setup()` yourself. `status()` says what answers on port 3737:

```ts
import { fileServerOf } from './lib/agent37/client/file-api.js';

await fileServerOf(box).setup();
await fileServerOf(box).status();   // state: 'ready', 'not_ready', 'gateway' or 'absent'
```

### What a write guarantees

Writes keep the guarantees of the exec path. The server writes a temp file beside the target and checks it against the body's length and sha256. Then it does one rename. The mode is kept and a symlink is followed.

Agent37's edge (the proxy in front of the instance) holds an upload until it is complete, then passes it on in a burst. So a client that drops out never reaches the server.

The staging covers what's left: a failure between the edge and the instance, a full disk, a server restart, and readers during the burst.

### The secret

Each file request is signed with a per-instance secret. Your backend derives it from one master secret, so nothing is stored per instance.

The secret reaches the server in two halves:

1. An exec writes the secret's sha256 (the "claim") where only the default user can write.
2. The secret then goes over HTTPS. The server compares it with the claim first. On a match it stores the secret, and only then removes the claim.

A wrong secret leaves the claim in place. Sending the secret that is already stored answers 200, so a retry after a lost answer succeeds. The secret itself never goes through exec (see [untrusted code](untrusted-code.md#code-you-dont-trust-at-all) for why).

### Why not Agent37's own file API

Agent37's agent images have their own file API (`/v1/files`, through their gateway on 3737). It writes straight onto the target:

- A reader can see a partial file during a write ([gateway#46](https://github.com/agent37-platform/gateway/issues/46)).
- A write that fails after the edge has passed it on (a full disk, a restart) would leave the file truncated. A client that drops out doesn't: the edge holds the upload until it is complete.
- Its `X-Expected-Mtime` check happens before the write rather than at it.

The kit doesn't use it. Getting it on your own template means building from an agent `-base` image ([what to build FROM](custom-templates.md#what-to-build-from)).

Why the kit's server is built the way it is, and what it leaves for later, is in [DECISIONS.md](../DECISIONS.md), "The file API".

## Measured

- **File API on `agent37-base` and own images:** `502 container_unreachable` at `/v1/files`.
- **A real Next.js project (10,899 files):** Mastra's `list_files` took 1.2 s and `grep` (ripgrep with `--json`) 2.3 s.
- **A 5 MB write, one instance:** 30.8 s through exec, 15.5 s as one HTTP request.
- **A 5 MB read, one instance:** 17.3 s through exec, 5.7 s as one HTTP request.
- **A 50 MB upload through the edge:** 130 s from the client, 0.5 s inside.
- **The kit's file server on `agent37-base`:** 20 MB in one request each way (the upload ran at the test machine's own uplink speed). A request to a sleeping instance woke it in 6.6 s. The server came back after a restart.
- **Agent37's file API, during a 50 MB write:** a reader saw six partial sizes.
