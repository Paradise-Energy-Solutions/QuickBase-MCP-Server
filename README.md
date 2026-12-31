# QuickBase MCP Server

A Model Context Protocol (MCP) server that provides maximum flexibility for QuickBase operations. This server allows you to create tables, add fields, modify relationships, and perform all QuickBase operations through MCP tools.

## Features

### Application Management
- Get application information
- List all tables
- Test connection

### Table Operations
- Create new tables
- Get table information
- Delete tables

### Field Management
- Get all fields for a table
- Create new fields (all types supported)
- Update existing fields
- Delete fields
- Support for formulas and relationships (lookups are added through the relationship tools)

### Record Operations
- Query records with filtering and sorting
- Get specific records
- Create single or multiple records
- Update existing records
- Delete records
- Search records by text
- Bulk operations

### Relationship Management
- Create parent-child relationships (QuickBase creates a new foreign key field in the child table)
- Get existing relationships
- Foreign key management

### Utility Functions
- Get and run reports
- Advanced querying capabilities
- Error handling and retry logic

## Installation

1. **Clone and setup the server:**
Navigate to the desired destination folder in your terminal, then run:
```bash
git clone https://github.com/Paradise-Energy-Solutions/QuickBase-MCP-Server
cd quickbase-mcp-server
npm install
```

> For CI/release builds, prefer `npm ci` (requires `package-lock.json`) for reproducible installs.

2. **Copy environment configuration:**
```bash
cp env.example .env
```

3. **Configure your QuickBase credentials in `.env`:**
```bash
# QuickBase Configuration
QB_REALM=yourname.quickbase.com
QB_USER_TOKEN=your_quickbase_user_token_here

# Optional: Default settings
QB_DEFAULT_TIMEOUT=30000
QB_MAX_RETRIES=3

# MCP Server Configuration
MCP_SERVER_NAME=quickbase-mcp
MCP_SERVER_VERSION=1.0.0

# Registered QuickBase Applications
# Add one block per app. The server discovers apps by scanning for QB_APP_<id>_NAME.
# At least one app must be registered; the server will not start without one.
#
# Finding your App ID:
#   Open the app in QuickBase. The URL will look like:
#   https://yourname.quickbase.com/db/bxxxxxxxxx
#   The alphanumeric segment after /db/ is the App ID (e.g. bxxxxxxxxx).
#
# Per-app safety flags (both default to the safe value if omitted):
#   QB_APP_<id>_READONLY          default: true   — blocks all write operations
#   QB_APP_<id>_ALLOW_DESTRUCTIVE default: false  — blocks delete operations

QB_APP_bxxxxxxxxx_NAME=My Primary App
QB_APP_bxxxxxxxxx_READONLY=false
QB_APP_bxxxxxxxxx_ALLOW_DESTRUCTIVE=false

QB_APP_byyyyyyyyyy_NAME=Archive (read-only)
QB_APP_byyyyyyyyyy_READONLY=true
QB_APP_byyyyyyyyyy_ALLOW_DESTRUCTIVE=false
```

### Safety flag interaction

`READONLY` and `ALLOW_DESTRUCTIVE` are checked as two independent guards, applied in that order:

| `READONLY` | `ALLOW_DESTRUCTIVE` | Effect |
|---|---|---|
| `true` | `false` | Read-only — all writes and deletes blocked **(safest)** |
| `false` | `false` | Read + write — deletes blocked |
| `false` | `true` | Full access — reads, writes, and deletes all permitted |
| `true` | `true` | Same as `READONLY=true` — `ALLOW_DESTRUCTIVE` is ignored |

> **Key rule:** When `READONLY=true`, all non-read tools are blocked before `ALLOW_DESTRUCTIVE` is ever evaluated. Setting `ALLOW_DESTRUCTIVE=true` has no practical effect unless `READONLY=false`.

4. **Build the project:**
```bash
npm run build
```

## Getting Your QuickBase User Token

1. Go to QuickBase → My Apps → User Account
2. Click "Manage user tokens"
3. Click "New user token"
4. Give it a name like "MCP Server"
5. Set appropriate permissions
6. Copy the token to your `.env` file

## Usage

### Run the server standalone:
```bash
npm start
```

### Add to your MCP client configuration:

Add to your MCP client configuration (e.g., Claude Desktop `claude_desktop_config.json`, or VS Code `mcp.json`).

App registration is read from the `.env` file in the server's package directory. Only `QB_REALM` and `QB_USER_TOKEN` need to appear in the client config — all app entries are loaded from `.env`.

**VS Code `mcp.json` (recommended — uses OS credential store for token):**
```json
{
  "inputs": [
    {
      "id": "qb_user_token",
      "type": "promptString",
      "description": "QuickBase user token",
      "password": true
    }
  ],
  "servers": {
    "quickbase": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/QuickBase-MCP-Server/dist/index.js"],
      "env": {
        "QB_REALM": "yourname.quickbase.com",
        "QB_USER_TOKEN": "${input:qb_user_token}"
      }
    }
  }
}
```

**Claude Desktop `claude_desktop_config.json`:**
```json
{
  "mcpServers": {
    "quickbase": {
      "command": "node",
      "args": ["/path/to/QuickBase-MCP-Server/dist/index.js"],
      "env": {
        "QB_REALM": "yourname.quickbase.com",
        "QB_USER_TOKEN": "your_token_here"
      }
    }
  }
}
```

> **Security note:** Do not paste your token directly into the VS Code `mcp.json` file if Settings Sync is enabled, as that file is uploaded to the cloud. Use the `password: true` input pattern shown above instead.

## Available Tools

### Application Tools
- `quickbase_list_apps` - List all apps registered in this server's `.env` (call this first to discover `appId` values)
- `quickbase_get_app_info` - Get live application metadata from QuickBase
- `quickbase_get_tables` - List all tables in an app
- `quickbase_test_connection` - Test connection to an app

> **All tools (except `quickbase_list_apps`) require an `appId` parameter.** Call `quickbase_list_apps` first to see registered apps and their IDs.

> **All create and update tools require `"confirm": true`** in their arguments. This covers tables, fields, records, webhooks, notifications, and all relationship operations. If you omit it you will receive: *"requires confirmation. Re-run with `{ "confirm": true, ... }`"*. Note: delete tools do **not** use `confirm` — they are controlled by the per-app `ALLOW_DESTRUCTIVE` flag instead.

### Table Tools
- `quickbase_create_table` - Create new table
- `quickbase_get_table_info` - Get table details
- `quickbase_delete_table` - Delete table

### Field Tools
- `quickbase_get_table_fields` - Get all fields
- `quickbase_create_field` - Create new field (not foreign key or lookup fields: use the relationship tools)
- `quickbase_update_field` - Update existing field
- `quickbase_delete_field` - Delete field

### Record Tools
- `quickbase_query_records` - Query with filters/sorting
- `quickbase_get_record` - Get specific record
- `quickbase_create_record` - Create new record
- `quickbase_update_record` - Update existing record
- `quickbase_delete_record` - Delete record
- `quickbase_bulk_create_records` - Create multiple records
- `quickbase_search_records` - Search by text

### Relationship Tools
- `quickbase_create_relationship` - Create a table relationship; QuickBase always creates a NEW foreign key field in the child table, optionally named (`foreignKeyFieldLabel`) and with lookups (`lookupFieldIds`)
- `quickbase_get_relationships` - Get existing relationships
- `quickbase_create_advanced_relationship` - Create a one-to-many relationship with a new foreign key field and renamed lookup fields in one step
- `quickbase_create_lookup_field` - Add a lookup to an existing relationship (through its foreign key field) and rename it
- `quickbase_validate_relationship` - Check that a field is a foreign key to the parent table and count orphaned child records
- `quickbase_get_relationship_details` - Get full relationship details
- `quickbase_create_junction_table` - Create a many-to-many junction table (validated first; left in place, and named in the error, if a later step fails)

### Webhook Tools
- `quickbase_create_webhook` - Create a webhook
- `quickbase_list_webhooks` - List webhooks for a table
- `quickbase_delete_webhook` - Delete a webhook
- `quickbase_test_webhook` - Test a webhook

### Notification Tools
- `quickbase_create_notification` - Create a notification
- `quickbase_list_notifications` - List notifications for a table
- `quickbase_delete_notification` - Delete a notification

### Utility Tools
- `quickbase_get_reports` - Get all reports
- `quickbase_run_report` - Run specific report

### Pipeline Tools (unofficial API)
- `quickbase_list_pipelines`, `quickbase_get_pipeline`, `quickbase_get_pipeline_step`, `quickbase_get_pipeline_yaml`, `quickbase_get_pipeline_activity`, `quickbase_get_pipeline_trigger_summary`, `quickbase_batch_get_pipeline_steps` - Inspect QuickBase Pipelines
- `quickbase_find_pipeline_users` - Look up a user ID by name or email
- `quickbase_start_impersonation`, `quickbase_end_impersonation` - Act as another user across several calls (or pass `impersonateUserId` to a single call)

These tools need the **Pipeline relay** described next.

## Pipeline Relay (shared daemon)

> **Unofficial API.** QuickBase's official API ([OpenAPI spec](https://developer.quickbase.com/qb-openapi-v3.json)) does not cover Pipelines or impersonation. The tools above call the endpoints the Pipelines web app itself uses (`/api/v2/pipelines/...`, `/api/pipeohod/...`, `/api/impersonation/...`). They have no machine-to-machine authentication and **may change or break without notice**.

Pipelines only answer to a logged-in browser session, so the MCP server cannot call them directly. Instead a small **relay** passes each request to a bookmarklet running in your own QuickBase tab, which makes the call with your session and hands the result back.

### How it works

The relay runs as **one shared background daemon** on `127.0.0.1:3737` (`QB_RELAY_PORT`), not inside each MCP server:

- Every Claude session starts its own MCP server process, but none of them binds the relay port. They talk to the daemon over authenticated loopback HTTP.
- Each Claude session asks for the daemon when it starts the MCP server, and the first one to ask starts it (detached, so it should survive that session closing; see Troubleshooting if it does not). Later sessions find it running. If it has exited (idle timeout, crash, upgrade) the next Pipeline call starts it again.
- You click the bookmarklet **once per browser tab**, however many Claude sessions you open or close. If the daemon restarts, an already-open Pipelines tab reconnects by itself within a few seconds.
- Requests from all sessions share the one browser connection and are served in order.

### One-time setup

1. Open `http://localhost:3737/setup` and drag the **QB Pipeline Relay** button to your bookmarks bar. (The daemon starts when a Claude session starts the QuickBase MCP server, so the page is available as soon as you have one open; or run `npm run relay:start`.)
2. Open the QuickBase Pipelines dashboard (`https://<your-realm>/nav/main/action/pipelines/dashboard`) while logged in.
3. Click the bookmarklet. You will see "QB Pipeline Relay active!".

Click it again only if you close or reload the tab. The bookmarklet itself did not change, so a bookmark you installed earlier keeps working.

### Commands

```bash
npm run relay:status   # is it running? pid, build, connected sessions, impersonation lock
npm run relay:stop     # ask it to stop (authenticated; it never signals a process)
npm run relay:start    # run it in the foreground (normally started automatically)
```

Add `-- --port 3799` to act on another port. State lives in `%LOCALAPPDATA%\quickbase-mcp\` on Windows (`~/.local/state/quickbase-mcp/` elsewhere): `relay.secret`, `relay.<port>.pid` and `relay.<port>.log`.

### Settings

| Variable | Default | Meaning |
|---|---|---|
| `QB_RELAY_PORT` | `3737` | Port the daemon listens on (loopback only). |
| `QB_RELAY_IDLE_MINUTES` | `60` | Exit after this long with no client traffic and no connected bookmarklet (`0` = never). It is started again on demand. |
| `QB_RELAY_STATE_DIR` | per user (above) | Where the secret, pid and log files live. |
| `QB_RELAY_LOCK_TTL_SECONDS` | `300` | An impersonation with no activity this long is treated as abandoned and ended by the daemon. |
| `QB_RELAY_LOCK_WAIT_SECONDS` | `20` | How long another session waits behind an impersonation before getting a "busy" message. |
| `QB_RELAY_REPLACE_LEGACY` | off | Migration only: see below. |

### Impersonation across sessions

Impersonation changes state in your *browser session*, so two Claude sessions must never interleave. The daemon holds an exclusive lock from the moment an impersonation starts until it ends; other sessions' Pipeline calls wait, and answer "busy" (naming the holder) if the wait runs out. An abandoned impersonation is ended by the daemon after `QB_RELAY_LOCK_TTL_SECONDS`.

### Security model

- The daemon listens on `127.0.0.1` only and rejects any request whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding).
- Calls from MCP processes need a per-user secret (`relay.secret`, created with owner-only permissions) sent in a custom header and compared in constant time. Any request carrying an `Origin` or `Sec-Fetch-*` header is refused even with the right secret, so a web page cannot drive the daemon.
- The bookmarklet endpoints accept only your QuickBase origin and refuse requests a browser did not issue as a CORS fetch (such as an `<img>` pointed at the relay).
- Every relayed path must start with `/api/` with no `//`, `..`, `@`, backslash, scheme or non-ASCII characters, so a path can never steer your CSRF token to another host.
- The daemon is started with only the realm and relay settings in its environment: never `QB_USER_TOKEN` or your app registry. Its log records the method and path (no query string, no user look-ups, no bodies) and never the secret or the CSRF token.
- Secrets in pipelines are masked. Every relay answer passes through `src/utils/secretRedaction.ts` before any Pipeline tool returns it, so credentials stored in pipelines (an `X-API-Key` header, `Authorization: Bearer ...`, `?api_key=` in a URL, a password in a step) come back as `<redacted>`, with names, URL hosts and IDs left readable; the rules and their known limits are documented at the top of that file.

### Upgrading from an older build

Older builds ran one relay *per Claude session*, and the newest session took the port from the others. After you rebuild:

1. Start new Claude sessions as usual. The first one replaces an **inactive** old relay on its own.
2. An old relay that still has your bookmarklet connected is **not** shut down by surprise. That session reports how to migrate: either close the Claude sessions still running the old build, or set `QB_RELAY_REPLACE_LEGACY=true` in `.env` once and restart that session. Remove the setting afterwards.
3. A daemon from an older build is replaced automatically, but only when that interrupts nobody (no bookmarklet connected, nothing queued, no impersonation); otherwise the message names its pid and version. Run `npm run relay:stop` when convenient.

### Troubleshooting

- **"The QuickBase Pipeline relay is not active"**: no bookmarklet is connected. Open the Pipelines dashboard and click the bookmarklet.
- **"The QuickBase Pipeline relay daemon is not available"**: it could not be started. Run `npm run relay:status` and read `relay.<port>.log` in the state directory. A common cause is another program on the port: set `QB_RELAY_PORT`.
- **"busy"**: another Claude session is impersonating someone; retry in a few seconds.
- **The relay stops when the Claude session that started it closes** (Windows can tie a child process to its parent's job): run `npm run relay:start` in a terminal, or add it to your Startup folder, and let the maintainers know so a different start method can be added.

### Why not a userscript?

A userscript manager (Tampermonkey and similar) could run the bookmarklet code automatically whenever the Pipelines dashboard is open, so activation becomes "have the dashboard open". It is not built in because it needs a userscript manager installed and a check of the `@match` and Content-Security-Policy behaviour against a live QuickBase page. The bookmarklet source is exposed by the setup page if you want to try it.

## Example Usage

### List registered apps (always start here):
```json
{
  "name": "quickbase_list_apps",
  "arguments": {}
}
```

### Create a new table:
```json
{
  "name": "quickbase_create_table",
  "arguments": {
    "confirm": true,
    "appId": "bxxxxxxxxx",
    "name": "New Projects",
    "description": "Project tracking table"
  }
}
```

### Add a field to a table:
```json
{
  "name": "quickbase_create_field",
  "arguments": {
    "confirm": true,
    "appId": "bxxxxxxxxx",
    "tableId": "your_table_id_here",
    "label": "Project Status",
    "fieldType": "text_choice",
    "choices": ["Planning", "Active", "Complete", "On Hold"],
    "required": true
  }
}
```

### Query records with filtering:
```json
{
  "name": "quickbase_query_records",
  "arguments": {
    "appId": "bxxxxxxxxx",
    "tableId": "your_table_id_here",
    "where": "{6.EX.'John'}",
    "top": 10,
    "sortBy": [{"fieldId": 3, "order": "DESC"}]
  }
}
```

### Create a new record:
```json
{
  "name": "quickbase_create_record",
  "arguments": {
    "confirm": true,
    "appId": "bxxxxxxxxx",
    "tableId": "your_table_id_here",
    "fields": {
      "6": {"value": "John Doe"},
      "7": {"value": "123 Main St"},
      "8": {"value": "john@example.com"}
    }
  }
}
```

## Field Types Supported

- `text` - Single line text
- `text_choice` - Single choice dropdown
- `text_multiline` - Multi-line text
- `richtext` - Rich text editor
- `numeric` - Number field
- `currency` - Currency field
- `percent` - Percentage field
- `date` - Date field
- `datetime` - Date/time field
- `checkbox` - Checkbox field
- `email` - Email field
- `phone` - Phone number field
- `url` - URL field
- `address` - Address field
- `file` - File attachment
- `formula` - Calculated field

Lookup and foreign key (reference) fields are not created with `quickbase_create_field`; use `quickbase_create_relationship`, `quickbase_create_advanced_relationship` or `quickbase_create_lookup_field`.

## Development

### Run in development mode:
```bash
npm run dev
```

### Run tests:

#### Unit Tests (with Coverage)
```bash
npm run test:unit
```

Runs 154 comprehensive unit tests with **78.62% code coverage**, exceeding the 70% target. Tests cover:
- All Zod schema validation (100% coverage)
- Tool definitions and schemas (100% coverage)
- Client methods and utilities (89.79% coverage)
- Error handling and edge cases

For more information, see [TESTING.md](TESTING.md).

#### Watch Mode (Development)
```bash
npm run test:unit:watch
```

Run tests in watch mode for continuous feedback during development.

#### Smoke Test
```bash
npm test
```

Quick smoke test that verifies tools are loaded correctly (runs before publishing).

#### Integration Test
To run the QuickBase integration test (requires `QB_REALM`, `QB_USER_TOKEN`, and at least one `QB_APP_<id>_NAME` entry in `.env`):
```bash
npm run test:integration
```

## Troubleshooting

### Common Issues

1. **"No QuickBase apps registered" on startup**
   - Your `.env` file has no `QB_APP_<id>_NAME` entries
   - Run `setup.js` again, or add entries manually (see `.env` configuration above)
   - Make sure the `.env` file is in the server package root directory

2. **`Unknown appId` error when calling a tool**
   - The `appId` you passed is not in the registry
   - Call `quickbase_list_apps` to see valid IDs
   - Add the app to `.env` and restart the server

3. **Finding App IDs**
   - Open the app in QuickBase in your browser
   - The URL will be: `https://yourname.quickbase.com/db/bxxxxxxxxx`
   - The alphanumeric segment after `/db/` is the App ID

4. **Authentication Error**
   - Check your user token is correct in `.env` and/or your MCP client config
   - Verify the token has permissions for each registered app
   - Ensure the realm hostname is correct (no `https://` prefix)

5. **Table/Field Not Found**
   - Verify table/field IDs are correct
   - Check you have permission to access the table

6. **Field Creation Fails**
   - Check field type is supported
   - Verify choices are provided for choice fields
   - Ensure formula syntax is correct for formula fields

### Enable Debug Logging
```bash
DEBUG=quickbase-mcp:*
```

To enable QuickBase API request/response logs (off by default):
```bash
QB_LOG_API=true
```

## Implementation Notes

This server provides the maximum flexibility for QuickBase operations by:

1. **Multi-App Support** - Register unlimited QuickBase apps in `.env`; switch between them per tool call via `appId`
2. **Per-App Safety Controls** - Each app independently configures `READONLY` and `ALLOW_DESTRUCTIVE` flags; unknown apps always default to the strictest safe settings
3. **Lazy Client Caching** - QuickBase API clients are created on first use and cached for the lifetime of the server process; no redundant connections
4. **Direct API Access** - Uses QuickBase REST API v1 directly
5. **Complete Field Support** - Supports all QuickBase field types
6. **Relationship Management** - Can create and manage table relationships
7. **Bulk Operations** - Efficient bulk record operations
8. **Advanced Querying** - Full QuickBase query syntax support
9. **Error Handling** - Comprehensive error handling and retry logic

## License

MIT License 
