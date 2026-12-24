// Build step: write the file server's text to templates/builder/file-server.cjs,
// the copy a template COPYs into its image. A unit test checks it matches.
import { writeFileSync } from 'node:fs';
import { FILE_SERVER } from '../dist/client/file-server.js';

writeFileSync(new URL('../templates/builder/file-server.cjs', import.meta.url), FILE_SERVER);
