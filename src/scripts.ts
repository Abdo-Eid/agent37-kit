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
  PROCESS_EXIT,
  processLogs as processLogsScript,
  processStatus as processStatusScript,
  restartProcess as restartProcessScript,
  startProcess as startProcessScript,
  stopProcess as stopProcessScript,
  type ProcessEntry,
  type StartProcessOptions as ProcessScriptOptions,
} from './client/background.js';
export {
  editFile as editFileWith, listFiles as listFilesWith, listFilesScript, parseFileList, readFile as readFileWith,
  runTogether as runTogetherWith, writeFile as writeFileWith,
  type FileListEntry, type ListFilesOptions, type Run, type TextEdit,
} from './client/files.js';
export { EDIT_SCRIPT } from './client/edit-script.js';
// Commands that can move to the background instead of stalling the caller (client/jobs.ts).
export {
  DEFAULT_JOBS_DIR, jobStatusScript, parseJobReports, runJobScript, type JobReport, type RunJobOptions,
} from './client/jobs.js';
// The native way to find servers: what listens, whatever started it (client/servers.ts).
export {
  START_SERVER_EXIT, listServersScript, parseServerList, startServerScript, stopServerScript,
  type ListServersOptions, type ListeningServer, type ServerList, type StartServerOptions,
} from './client/servers.js';
/** Quote a value so `sh` takes it literally; unset Agent37's own variables. */
export { PLATFORM_ENV_PREFIXES, STRIP_PLATFORM_ENV, quote } from './client/shell.js';
