# Files without a file API

Agent37's agent templates (Hermes and the other agent images) serve a file API at `https://{id}.agent37.app/v1/files`. `agent37-base` and templates built from your own image don't: we measured `502 container_unreachable` there. So every file operation in this repo is a shell command sent through exec. That works on every image with GNU coreutils, and it means one code path for every template.

## Writing: stage, then rename

A write sends the content as base64 in pieces of 448 KiB (about 600 KB after base64, under the 1 MB request cap):

1. The first request creates a hidden file beside the target (`.mastra-<uuid>`, mode 600, failing if it already exists) and appends the first piece.
2. Each next request appends one piece.
3. The last request moves the staged file over the target with `mv -fT`.

A rename happens in one instant, so a dev server, a `cat` or a preview never sees half a file, and a failed piece never replaces a good file. On any failure the staged file is removed. The publish step also follows a symlink to its target (like `fs.writeFile`) and copies the old file's mode, so a script stays executable.

Base64 matters: file content never touches shell quoting, so quotes, backticks and `$` in code can't break the command. Never send file content through a model's shell tool for the same reason.

## Editing: send the change, not the file

`editFile` sends a small Node script plus the edits (`[{ oldText, newText }]`) in one request. The script runs in the instance, finds every `oldText` in the file as it was before the call, refuses a match that is missing, repeated or overlapping, and saves through the same stage-and-rename. Only the edits cross the network, so the file's size doesn't matter, and the error messages are written for a model to act on:

```text
Edit 2 of 2: old_text was not found in the file. Read the file again and copy the text exactly, including spaces and line breaks. Nothing was changed.
```

## Reading and listing (`Agent37Filesystem`)

`Agent37Filesystem` reads in 360 KiB chunks (`head -c`, then `dd skip=`), because base64 output must stay under the 512 KB stdout cap. It lists a whole tree in one request with `find -printf`, gzipped and base64-encoded, and prunes `.git` and `node_modules` inside the instance. On a real Next.js project (10,899 files) Mastra's `list_files` took 1.2 s and `grep` (ripgrep with `--json`) 2.3 s.

## When to use the file API instead

If you build on an agent template or a `-base` image that runs Agent37's gateway, the file API is there and supports a conditional write (`X-Expected-Mtime`, `412 modified` when the file changed). It saves the base64 overhead on large files. The shell approach still works on those images, so you can start with it everywhere and switch per template later.
