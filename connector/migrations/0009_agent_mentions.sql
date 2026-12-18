-- Claude mentions (LC-144 stage 3, design docs/superpowers/specs/2026-12-18-claude-mentions-design.md
-- §3.1). agent_mentions records each mention the connector fired a Claude Code routine for: a comment
-- given the agent tag (kind comment), another block given it (tagged), or a task assigned to the agent
-- (task). The primary key is what makes a mention fire at
-- most once: deliverMentions inserts the row as 'firing' before it calls Anthropic, and a conflict
-- means the block already fired or is firing. The CHECKs are OR chains, not IN (...), which bills an
-- extra row on every INSERT and UPDATE (see 0004).
--
-- graphs.mentions is the per-graph switch, off by default: the owner turns it on in the wizard, and
-- no MCP tool can. graphs.mention_tag is the agent tag's name (default Claude, so #Claude asks); the
-- owner can rename it in the wizard. GraphStore reads both from the row it already reads, so no tool
-- call reads more.
--
-- Cost (test/mentions-fire.test.ts pins it from D1 meta): a fired mention reads 1 row (its graph)
-- and writes the row with its index entry, then the update to 'fired'; a duplicate writes nothing.
-- agent_mentions_recent keeps the wizard's "last 10" list to the rows it shows, whatever the table
-- holds. Idle, nothing reads or writes these tables.
CREATE TABLE agent_mentions (
  graph_id TEXT NOT NULL,
  block_uuid TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind = 'comment' OR kind = 'tagged' OR kind = 'task'),
  state TEXT NOT NULL CHECK(state = 'firing' OR state = 'fired' OR state = 'failed'),
  created_at INTEGER NOT NULL,
  fired_at INTEGER,
  session_id TEXT,
  session_url TEXT,
  error TEXT,
  PRIMARY KEY (graph_id, block_uuid)
) WITHOUT ROWID;
CREATE INDEX agent_mentions_recent ON agent_mentions(graph_id, created_at);
ALTER TABLE graphs ADD COLUMN mentions INTEGER NOT NULL DEFAULT 0 CHECK(mentions = 0 OR mentions = 1);
ALTER TABLE graphs ADD COLUMN mention_tag TEXT NOT NULL DEFAULT 'Claude' CHECK(length(mention_tag) >= 1 AND length(mention_tag) <= 64);
