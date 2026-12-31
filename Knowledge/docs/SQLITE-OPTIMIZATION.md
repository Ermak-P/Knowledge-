> Historical design notes. Not current setup or migration instructions; see [README](../README.md) for the SQL Server-only release.

# SQLite performance and compatible maintenance

This revision retains the existing SQLite format, revision tables, optional operations, journal format,
product 0.5.0rc1, and all authority/approval formats. Identify its distribution by
the exact Git revision and installed source, not just the version.

Operational reads bulk-read history and validate each revision once, reduce every
event in rowid order using an ID dictionary, and reuse this validated view only
inside the same owned SQLite transaction. Binding allocation remains revision
scoped under BEGIN IMMEDIATE; application order is insertion order, independent
of clocks. Old-revision signals cannot become the state of a newer revision.
Every authoritative row is still checked, including unrelated rules, history and
events. Reads remain linear in total history. No projection, trust by file time,
global cache, model reinterpretation or new authority source is introduced.

Mutation, transaction boundaries, cursors and SQL tracing invalidate the local
view; ordinary sqlite3 connections have an uncached fallback. Returned public
records are detached copies. Queue IDs hash an already validated candidate once;
duplicate lookup reuses checked rows and compares exact payload text and then
objects, preserving predecessor IDs and identity conflicts. No payload hash column
or uniqueness/backfill is added. Canonical/schema/filesystem validation remains.

Maintenance applies only to the Knowledge database. The old Harness outbox index and its maintenance commands belong to the archived project and are not supported here.
