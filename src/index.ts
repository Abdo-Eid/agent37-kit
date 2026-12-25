// The base: one Agent37 instance and the whole HTTP API, with no framework.
// Mastra's sandbox and filesystem are in mastra/, and the shell scripts
// behind the classes in scripts.ts.

// One instance: commands, files, long-running processes, links, settings, lifecycle.
export {
  Agent37Instance, maskSecret,
  type CreateInstanceOptions, type DownloadOptions, type FileTransport, type FileTransportFactory, type InstanceOptions,
  type InstanceSettings, type PortLink, type ProcessStatus, type StartOptions, type UrlOptions, type UrlStore,
} from './instance.js';

// The whole HTTP API, including what isn't one instance: listing instances, templates, usage and billing.
export {
  Agent37Api, BLOCKED_PORTS, isPreviewPort,
  type Budget, type ExecOptions, type ExecUser, type InstanceChanges, type InstanceInfo, type Metrics, type Network,
  type Output, type PortUrl, type ResizeResult, type TemplateInfo, type UpdateResult,
} from './client/api.js';
export { packFolder } from './client/pack.js';
export type { FileListEntry, ListFilesOptions, TextEdit } from './client/files.js';
export type { ProcessEntry } from './client/background.js';
export type { ListeningServer, ServerList } from './client/servers.js';
// The file server on port 3737, an add-on for an instance's `files` (DECISIONS.md, "The file API").
export {
  FILE_API_PORT, FILE_SERVER_PROCESS, FileApiClient, FileServer, deriveFileSecret, fileServer, fileServerOf, signRequest,
  type FileApiState, type FileServerOptions,
} from './client/file-api.js';
export { FILE_SERVER, FILE_SERVER_PROTOCOL, FILE_SERVER_VERSION } from './client/file-server.js';
export { Agent37Error } from './errors.js';
