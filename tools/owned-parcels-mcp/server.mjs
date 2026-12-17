#!/usr/bin/env node
// MCP server: check_owned_parcels(state, county, apns) -> which APNs we already own. Read-only.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { checkOwned, listCounties } from './lib.mjs';

const server = new McpServer({ name: 'owned-parcels', version: '0.1.0' });

server.tool(
  'list_counties',
  'Read-only. Lists every County (State + County) Nexcrest holds, with the number of parcels in each. Use the state and county names it returns as inputs to check_owned_parcels.',
  {},
  async () => {
    try {
      const result = await listCounties();
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `list_counties failed: ${err.message}` }] };
    }
  },
);

server.tool(
  'check_owned_parcels',
  'Read-only. For one County (State + County) and a list of APNs, reports which parcels we already own. Matches on normalized APN. Signed in as the app admin role.',
  {
    state: z.string().describe('State name or code, e.g. "North Carolina" or "NC"'),
    county: z.string().describe('County name, e.g. "Durham"'),
    apns: z.array(z.string()).min(1).max(500).describe('APNs to check, as written in Land Portal'),
  },
  async ({ state, county, apns }) => {
    try {
      const result = await checkOwned({ state, county, apns });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `check_owned_parcels failed: ${err.message}` }] };
    }
  },
);

await server.connect(new StdioServerTransport());
