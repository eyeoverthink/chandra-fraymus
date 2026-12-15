/** Registers the built-in adapter types with the registry (imported once by the provider routes and services). */
import { registerAdapter, getAdapter } from '../registry.js';
import local from './local-comfy.js';
import worker from './worker.js';
import mcp from './mcp.js';
import http from './http.js';
import hf from './hf.js';

for (const [type, a] of Object.entries({ local, worker, mcp, http, hf })) if (!getAdapter(type)) registerAdapter(type, a);
