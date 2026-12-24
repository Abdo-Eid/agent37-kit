// A small program that runs ON the instance, not on your server. `editFile`
// (files.ts) sends it there together with the changes, so the file being
// edited never crosses the network: only the changes go in, and only "done" or
// a reason comes back. The file's size doesn't matter.
//
// It is kept as text because the server only passes it along. The instance
// runs it with plain Node (every Agent37 system image has it), so it must be
// plain JavaScript with no packages.
//
// In:  the file's path as the argument, and JSON on stdin: [{ oldText, newText }]
// Out: exit code 0 when saved. Otherwise exit code 1, nothing saved, and the
//      reason on stderr, written for the model to read.
// (String.raw keeps every backslash below exactly as typed.)
//
export const EDIT_SCRIPT = String.raw`
const fs = require("fs");
const nodePath = require("path");

function fail(reason) {
  process.stderr.write(reason + " Nothing was changed.");
  process.exit(1);
}

const given = process.argv[1];
const edits = JSON.parse(fs.readFileSync(0, "utf8"));

if (!fs.existsSync(given)) fail("This file does not exist. Create it with a whole-file write instead.");
// Edit what a symlink points to, and keep the link itself.
const path = fs.realpathSync(given);
const stat = fs.statSync(path);
if (!stat.isFile()) fail("This path is a folder, not a file.");
const bytes = fs.readFileSync(path);
const content = bytes.toString("utf8");
// Images and similar files don't survive being read as text, so refuse them.
if (!Buffer.from(content, "utf8").equals(bytes)) fail("This is not a text file.");

// Find every place first, always in the file as it was before this call, so
// one change can never alter what another one matches.
const places = edits.map(({ oldText, newText }, i) => {
  const name = "Edit " + (i + 1) + " of " + edits.length;
  if (!oldText) fail(name + ": the text to replace is empty. Copy the exact text to replace from the file.");
  const start = content.indexOf(oldText);
  if (start === -1) {
    fail(name + ": the text to replace was not found in the file. Read the file again and copy the text exactly, including spaces and line breaks.");
  }
  if (content.indexOf(oldText, start + 1) !== -1) {
    fail(name + ": the text to replace appears more than once in the file. Include more of the text around it so it matches one place.");
  }
  return { name, start, end: start + oldText.length, newText };
});

// Build the new file from top to bottom: the untouched text before each
// change, then its new text. (Not String.replace, which gives "$&" and
// similar text inside newText a special meaning.)
places.sort((a, b) => a.start - b.start);
let result = "";
let done = 0; // how far into the old file we have copied
for (const place of places) {
  if (place.start < done) fail(place.name + " overlaps another edit. Merge them into one edit.");
  result += content.slice(done, place.start) + place.newText;
  done = place.end;
}
result += content.slice(done);

// Write to a temporary file beside the real one, then rename it into place. A
// rename happens in one instant, so nobody ever sees a half-written file. The
// random name keeps two saves apart; the mode is kept, so a script stays
// executable.
const temp = nodePath.join(nodePath.dirname(path), "." + nodePath.basename(path) + "." + require("crypto").randomUUID() + ".tmp");
try {
  fs.writeFileSync(temp, result, { mode: stat.mode & 0o7777, flag: "wx" });
  fs.chmodSync(temp, stat.mode & 0o7777);
  fs.renameSync(temp, path);
} catch (error) {
  try { fs.unlinkSync(temp); } catch {}
  fail("Could not save the file: " + error.message + ".");
}
`;
