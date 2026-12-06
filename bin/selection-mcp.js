#!/usr/bin/env node
import { serveSelection } from '../lib/coding/packet-mcp.js';
await serveSelection(process.argv[2]);
