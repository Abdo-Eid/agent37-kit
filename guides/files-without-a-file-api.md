# Files without a file API

Agent37's agent templates (Hermes and the other agent images) serve a file API at `https://{id}.agent37.app/v1/files`. `agent37-base` and templates built from your own image don't: we measured `502 container_unreachable` there. So by default every file operation in this repo is a shell command sent through exec; [the kit's file server](#when-files-outgrow-exec-the-kits-file-server) below is the exception. Exec works on every image with GNU coreutils, and it means one code path for every template.

## Writing: stage, then rename

A write sends the content as base64 in pieces of 448 KiB (about 600 KB after base64, under the 1 MB request cap):

1. The first request creates a hidden file beside the target (`.agent37-<uuid>`, mode 600, failing if it already exists) and appends the first piece.
2. Each next request appends one piece.
3. The last request moves the staged file over the target with `mv -fT`.

A rename happens in one instant, so a dev server, a `cat` or a preview never sees half a file, and a failed piece never replaces a good file. On any failure the staged file is removed. The publish step also follows a symlink to its target (like `fs.writeFile`) and copies the old file's mode, so a script stays executable.

Base64 matters: file content never touches shell quoting, so quotes, backticks and `$` in code can't break the command. Never send file content through a model's shell tool for the same reason.

## Editing: send the change, not the file

`editFile` sends a small Node script plus the edits (`[{ oldText, newText }]`) in one request. The script runs in the instance, finds every `oldText` in the file as it was before the call, refuses a match that is missing, repeated or overlapping, and saves through the same stage-and-rename. Only the edits cross the network, so the file's size doesn't matter, and the error messages are written for a model to act on:

```text
Edit 2 of 2: the text to replace was not found in the file. Read the file again and copy the text exactly, including spaces and line breaks. Nothing was changed.
```

## Reading and listing (`Agent37Filesystem`)

`Agent37Filesystem` reads in 360 KiB chunks (`head -c`, then `dd skip=`), because base64 output must stay under the 512 KB stdout cap. It lists a whole tree in one request with `find -printf`, gzipped and base64-encoded, and prunes `.git` and `node_modules` inside the instance. On a real Next.js project (10,899 files) Mastra's `list_files` took 1.2 s and `grep` (ripgrep with `--json`) 2.3 s.

## When files outgrow exec: the kit's file server

Exec costs a round trip per piece, plus base64. Measured on one instance, a 5 MB write took 30.8 s through exec and 15.5 s as one HTTP request; a 5 MB read took 17.3 s against 5.7 s. The kit can run its own small file server on the instance's port 3737 and use it for whole-file reads and writes and folder downloads, with exec as the fallback (`fileApi` on `Agent37Instance`):

```ts
const box = await Agent37Instance.create({ fileApi: 'install', fileSecret: id => deriveFileSecret(process.env.FILE_MASTER!, id) });
await box.writeFile('assets/hero.png', png);        // one HTTPS request, staged and renamed like the exec path
const zip = await box.downloadFolder('.');          // the project as .tar.gz, without node_modules and .git
```

- `install` writes the server to `~/.agent37-kit/` and runs it as a process that comes back after a reboot. `baked` is for an image that starts it itself, as `templates/builder` does. `off` (the default) is exec only.
- Writes keep the guarantees above: a temp file beside the target, checked against the body's length and sha256, then one rename; the mode is kept and a symlink followed. Agent37's edge holds an upload until it is complete and then passes it on in a burst (50 MB: 130 s from the client, 0.5 s inside), so a client that drops out never reaches the server. The staging covers what's left: a failure between the edge and the instance, a full disk, a server restart, and readers during the burst.
- Each request is signed with a per-instance secret your backend derives from one master secret, so nothing is stored per instance. The secret reaches the server in two halves: an exec writes its sha256 where only the default user can write, then the secret goes over HTTPS. The server compares it with that claim first; on a match it stores the secret and only then removes the claim. A wrong secret leaves the claim in place, and sending the secret that is already stored answers 200, so a retry after a lost answer succeeds. The secret itself never goes through exec (see [untrusted code](untrusted-code.md#code-you-dont-trust-at-all) for why).
- Measured on `agent37-base`: 20 MB in one request each way (the upload ran at the test machine's own uplink speed), a request to a sleeping instance woke it in 6.6 s, and the server came back after a restart.

Agent37's own file API on its agent images (`/v1/files` through their gateway on 3737) writes straight onto the target: during a 50 MB write a reader saw six partial sizes ([gateway#46](https://github.com/agent37-platform/gateway/issues/46)), a write that fails partway would leave the file truncated, and its `X-Expected-Mtime` check happens before the write rather than at it. The kit doesn't use it; getting it on your own template means building from an agent `-base` image ([what to build FROM](custom-templates.md#what-to-build-from)). Why the server is built the way it is, and what it leaves for later: [DECISIONS.md](../DECISIONS.md), "The file API".
