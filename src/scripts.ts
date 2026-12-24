// The shell scripts Agent37Instance sends, for building something of your own
// on the same pieces. Each `…Script` returns the text of one exec; combine
// several in one exec with `Agent37Instance.runTogether` and read each part
// with its `parse…` function. The `…With` functions take a `Run` (one raw
// exec) and do the whole job.
export {
  ensureProcess as ensureProcessScript,
  installBootHook as installBootHookScript,
  listProcesses as listProcessesScript,
  parseProcessList,
  processLogs as processLogsScript,
  processStatus as processStatusScript,
  startProcess as startProcessScript,
  stopProcess as stopProcessScript,
  STRIP_PLATFORM_ENV,
  type ProcessEntry,
  type StartProcessOptions as ProcessScriptOptions,
} from './client/background.js';
export {
  editFile as editFileWith, listFiles as listFilesWith, listFilesScript, parseFileList, readFile as readFileWith,
  runTogether as runTogetherWith, writeFile as writeFileWith,
  type FileListEntry, type ListFilesOptions, type Run, type TextEdit,
} from './client/files.js';
export { EDIT_SCRIPT } from './client/edit-script.js';
