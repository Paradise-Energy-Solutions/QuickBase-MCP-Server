# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- **Pipeline relay is now one shared background daemon** (`dist/relay/daemon.js`) instead of a server inside every MCP process. Previously each Claude session started its own relay and the newest one took the port, so only the most recently started session's Pipeline tools worked. Now every session talks to the single daemon over authenticated loopback HTTP, the first session to start the MCP server starts it (detached, so it should survive sessions closing), and you click the bookmarklet once per browser tab. An already-open Pipelines tab re-attaches by itself if the daemon restarts; the bookmarklet itself is unchanged.
- Pipeline impersonation is serialised across sessions by an exclusive lock held from start to end (with a TTL; an abandoned impersonation is ended by the daemon), so one session's call can no longer run as another's identity.
- The relay no longer shuts down whatever holds its port. A healthy daemon is never stopped by a newcomer; an older daemon is replaced only when idle, and an active old-build relay only with `QB_RELAY_REPLACE_LEGACY=true`.
- New commands `npm run relay:start`, `relay:stop` and `relay:status`; new settings `QB_RELAY_IDLE_MINUTES`, `QB_RELAY_STATE_DIR`, `QB_RELAY_LOCK_TTL_SECONDS`, `QB_RELAY_LOCK_WAIT_SECONDS` and `QB_RELAY_REPLACE_LEGACY` (see `env.example` and the README).

### Security
- Pipeline tool output masks the credentials stored in pipelines. Every relay answer (data, error text and thrown errors) is masked before any Pipeline tool sees it: values under secret-looking names (headers, properties, query parameters, and everything nested under them), `Bearer`/`Basic` credentials, URL passwords, well-known token shapes and the paths of common webhook URLs become `<redacted>`, keeping names, hosts and IDs readable. See `src/utils/secretRedaction.ts` for the rules and known limits.
- Relay requests are validated before they can be queued: the path must start with `/api/` and contain no `//`, `..`, `@`, backslash, scheme or non-ASCII characters, so the bookmarklet's CSRF token cannot be steered to another host.
- Every relay endpoint now checks the `Host` header (DNS rebinding); `/relay/hello` and `/relay/pending` also require the QuickBase origin and a CORS-mode fetch (previously only `/relay/result` did).
- The daemon's control API requires a per-user secret (owner-only file, constant-time compare) and refuses any request carrying an `Origin` or `Sec-Fetch-*` header. The daemon is started with only relay settings in its environment, never `QB_USER_TOKEN`.

### Fixed
- The error of a create, update or delete call answered with HTTP 502 or 503 (webhook and notification calls included) now says that QuickBase may already have done the work and to check before trying again, and a failed junction table step says it may have succeeded. `quickbase_create_advanced_relationship` now refuses lookup labels that differ only in capitals or repeat `referenceFieldLabel`, and `quickbase_create_lookup_field` refuses a blank `lookupFieldLabel`, all before writing anything.
- A create, update or delete call answered with HTTP 502 or 503 was sent again, although QuickBase may already have done the work, which could create a record, field, table or relationship twice. These calls now return the error at once; check whether the change was made before running them again. Reads, including record queries and report runs, are still retried, and so is every call answered with HTTP 429.
- A relay request that timed out while still queued could later run in the browser anyway; it is now withdrawn.
- When an abandoned impersonation had already ended, the relay's cleanup took QuickBase's "No active impersonation" answer for a failure and kept retrying while other sessions' Pipeline calls waited. The cleanup now counts it as ended.
- A dropped bookmarklet connection (closed or reloaded tab) no longer swallows the next request.
- `quickbase_get_relationships` and `quickbase_get_relationship_details` failed because they called a path QuickBase does not offer for reading. They now read the list path, follow every page, and report each foreign key field ID. The details tool now returns each relationship's own key, lookup and summary fields in place of `relatedFields`, which was always empty. Both list only the relationships in which the given table is the child.
- `quickbase_create_field` and `quickbase_update_field` sent `tableId` in the body; QuickBase needs it as a query parameter. `lookup` and `reference` are no longer offered as field types, because the API rejects them.
- `quickbase_create_relationship` no longer takes `foreignKeyFieldId` (QuickBase discarded it and always created a new foreign key field). A supplied `foreignKeyFieldId` is now rejected with an explanation. New optional `foreignKeyFieldLabel` and `lookupFieldIds`; the reply names the new foreign key field.
- `quickbase_create_lookup_field` now adds the lookup through the relationship update and renames it, refusing a missing, non-foreign-key or wrong-parent field or an existing lookup before it writes.
- `quickbase_create_advanced_relationship` makes one relationship call (no extra foreign key field) and renames the lookups; `relationshipType` is limited to `one-to-many`. It checks the lookup fields before writing and names the foreign key field if a later step fails.
- `quickbase_create_junction_table` validates both tables, field types (aliases `text_choice`, `text_multiline`, `richtext`, `multiselect` are translated) and labels before creating anything. If a later step fails, the table is left in place and the error names it.
- `quickbase_validate_relationship` recognises a foreign key by its property (any field type), checks the parent table, compares against the parent key field (not always 3) and user-object keys, and pages through all records.

## [1.0.0] - 2024-12-11

### Added
- Initial release of QuickBase MCP Server
- Comprehensive QuickBase API integration
- Application management tools (get info, list tables, test connection)
- Table operations (create, read, update, delete)
- Field management (all field types supported including lookups and formulas)
- Record operations (query, create, update, delete, bulk operations)
- Relationship management (create and get relationships)
- Report tools (get reports, run reports)
- Advanced querying with filtering and sorting
- Text search capabilities
- Error handling and retry logic
- TypeScript support with full type definitions
- Comprehensive documentation and examples
- MIT license for open source use

### Features
- **Full QuickBase API Coverage**: Supports all major QuickBase operations
- **Type Safety**: Complete TypeScript definitions for all tools and responses
- **Error Handling**: Robust error handling with automatic retries
- **Flexible Configuration**: Easy setup with environment variables
- **Production Ready**: Tested and optimized for production use
- **Developer Friendly**: Clear documentation and examples

### Tools Available
- `quickbase_get_app_info` - Get application information
- `quickbase_get_tables` - List all tables in application
- `quickbase_test_connection` - Test QuickBase connection
- `quickbase_create_table` - Create new table
- `quickbase_get_table_info` - Get table details
- `quickbase_delete_table` - Delete table
- `quickbase_get_table_fields` - Get all fields for a table
- `quickbase_create_field` - Create new field (all types supported)
- `quickbase_update_field` - Update existing field
- `quickbase_delete_field` - Delete field
- `quickbase_query_records` - Query records with filtering/sorting
- `quickbase_get_record` - Get specific record
- `quickbase_create_record` - Create new record
- `quickbase_update_record` - Update existing record
- `quickbase_delete_record` - Delete record
- `quickbase_bulk_create_records` - Create multiple records
- `quickbase_search_records` - Search records by text
- `quickbase_create_relationship` - Create table relationship
- `quickbase_get_relationships` - Get existing relationships
- `quickbase_get_reports` - Get all reports
- `quickbase_run_report` - Run specific report

### Supported Field Types
- Text, Text Choice, Multi-line Text, Rich Text
- Numeric, Currency, Percent
- Date, DateTime
- Checkbox, Email, Phone, URL, Address
- File Attachment
- Lookup, Formula, Reference

## [Unreleased]

### Planned
- Enhanced bulk operations
- Advanced relationship management
- Custom field validation
- Performance optimizations
- Additional utility functions 