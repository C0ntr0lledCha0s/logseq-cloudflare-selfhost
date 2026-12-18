# Tool index

Every tool the connector offers, grouped by job. Each row says when to reach for it. The tool's own description and `connector_help` hold the full rules. A tool can be missing from a session (for example `semantic_search` where the graph isn't indexed): use only the tools the session lists.

## Start and orient

| Tool | Use it to |
|---|---|
| `list_graphs` | Call first: the graphs this session reaches, each with the alias every other tool's `graph` takes and its mode. |
| `connector_help` | Read the writing rules once before the first write in a conversation. |
| `kb_index` | Start a broad question: every page grouped by class, with its summary and UUID. |
| `get_graph_schema` | See every tag and property with types, choices and usage counts in one call. |
| `get_sync_status` | Check a graph's sync state: latest change, last write, counts, clients online, index status. |

## Find

| Tool | Use it to |
|---|---|
| `search_graph` | Find pages, blocks, tags and properties by the exact words in their titles and text. |
| `semantic_search` | Find blocks by meaning when the exact words may differ. |
| `semantic_index_status` | See how much of a graph the meaning search covers. |
| `run_named_query` | Answer a common question as server code: stale projects, undecided meetings, open tasks by client, pages missing a value, work items. |
| `datalog_query` | Ask a read-only Datalog question no other tool answers. |
| `list_tasks` | List tasks by status, priority or text: what is outstanding. |
| `list_pages` | Page through all pages, filtered by created or updated date. |
| `list_changes_since` | See what changed since a time, grouped by page: for digests and reviews. |
| `get_activity_log` | See what the connector itself changed, newest first. |

## Read

| Tool | Use it to |
|---|---|
| `get_page_outline` | Read a page as markdown with links resolved; read a big one in parts. |
| `get_page` | Read one page's tags and properties by UUID, title or date. |
| `get_block` | Read one block or page by UUID, without its children. |
| `get_blocks` | Read up to 100 blocks or pages by UUID in one call. |
| `list_page_blocks` | Page through a page's top-level blocks. |
| `get_page_backlinks` | See how a page is used: links, tagged objects and property values, with counts. |
| `list_page_references` | List the blocks and pages that link to a page. |
| `list_tag_objects` | List every page or block with a tag. |
| `list_favorites` | Read the sidebar's Favorites list in order. |
| `list_assets` | List the graph's files and images. |
| `read_file` | Read a saved asset back by its UUID. |
| `get_mention` | Read one Claude mention (a block tagged with the agent tag, or a task assigned to Claude) and where to reply; for the mentions routine. |

## Schema: tags and properties

| Tool | Use it to |
|---|---|
| `list_tags` | Check a tag exists before creating or applying it. |
| `get_tag` | Read a tag's properties and what it extends. |
| `create_tag` | Create a tag, with what it extends and its properties (only when asked). |
| `update_tag` | Change a tag's title, extends or properties. |
| `delete_tag` | Delete a tag (dry-run first). |
| `promote_page_to_tag` | Turn an existing page into a tag (dry-run first). |
| `list_properties` | Check a property exists before creating it. |
| `get_property` | Read a property's type, choices and classes before setting a value. |
| `create_property` | Define a property with its type, choices or classes (only when asked). |
| `update_property` | Change a property's title, choices or classes, or convert text values to choices. |
| `delete_property` | Delete a property and its values (dry-run first). |

## Write

| Tool | Use it to |
|---|---|
| `suggest_links` | Find the words in a draft that should link to existing pages; never writes. |
| `insert_block_tree` | Write a whole note as one nested tree on a page or under a block: the usual write. |
| `batch_insert_block_trees` | Build or fill several pages in one call. |
| `insert_block_children` | Add trees under an existing block. |
| `capture_to_today` | Append notes to today's journal. |
| `create_page` | Create a page by title (check it doesn't exist first). |
| `create_task` | Create a task with status, priority and dates; never `TODO` text. |
| `update_block` | Replace one block's text or display type. |
| `batch_update_blocks` | Change up to 100 block titles in one call. |
| `update_page` | Rename a page. |
| `set_block_property` | Set one tag or property on a block or page. |
| `batch_set_block_property` | Set a note's tags and properties in one atomic call. |
| `move_blocks` | Move blocks under or beside a block or page. |
| `batch_move_blocks` | Move many blocks to different places in one call. |
| `refresh_refs` | Re-apply link and tag handling to older blocks (dry-run unless applied). |
| `save_document` | Save text or a base64 file as an asset linked from a page or the journal. |
| `save_file_from_url` | Download a public https file as an asset linked from a page or the journal. |
| `set_page_favorite` | Add a page to the favourites, or remove it. |
| `reorder_favorites` | Set the favourites' order from the full list. |

## Delete

Dry-run first, show the user the summary, and don't retry a refused delete. A `write-no-delete` token refuses all of these.

| Tool | Use it to |
|---|---|
| `delete_block_property` | Remove one property value (one tag, one linked page) from a block or page. |
| `batch_delete_block_property` | Remove property values from many blocks in one call. |
| `delete_block` | Delete one block and its children. |
| `delete_blocks` | Delete up to 100 blocks in one call. |
| `delete_blank_blocks` | Delete empty leaf blocks from up to 20 pages. |
| `delete_page` | Move a page and its blocks to the Recycle bin. |

## Health

| Tool | Use it to |
|---|---|
| `get_graph_health` | Find tidy-up work: unused tags and properties, duplicates, page gaps, broken refs, missing values. |
