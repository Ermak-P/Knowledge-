-- Additive stage. Backfill, validation and final constraints occur in storage_v7.
ALTER TABLE kn.source_files ADD field_mask int NULL, primary_blob varchar(64) NULL,
 content_hash varchar(71) NULL, byte_count bigint NULL, partition_key binary(32) NULL, analysis_status varchar(32) NULL;
CREATE TABLE kn.source_partitions(project_id int NOT NULL REFERENCES kn.projects(id),partition_key binary(32) NOT NULL,
 path nvarchar(max) NOT NULL, PRIMARY KEY(project_id,partition_key));
ALTER TABLE kn.source_observations ADD line int NULL, statement nvarchar(max) NULL, category varchar(64) NULL, unsupported bit NULL;
ALTER TABLE kn.document_bodies ADD utf16_hash binary(32) NULL, char_count int NULL;
ALTER TABLE kn.semantic_graphs ADD solution_key char(64) NULL,
 target_framework AS (CONVERT(nvarchar(128),JSON_VALUE(metadata,'$.target')) COLLATE Latin1_General_100_BIN2) PERSISTED,
 build_configuration AS (CONVERT(nvarchar(128),JSON_VALUE(metadata,'$.configuration')) COLLATE Latin1_General_100_BIN2) PERSISTED;
ALTER TABLE kn.proposals ADD archive_payload varbinary(max) NULL;
ALTER TABLE kn.review_batches ADD archive_payload varbinary(max) NULL;
ALTER TABLE kn.engineering_history ADD payload_digest char(64) NULL, wire_bytes int NULL;
CREATE TABLE kn.test_cases(
 project_id int NOT NULL, kind varchar(16) NOT NULL CHECK(kind='run'),
 run_id nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL, revision bigint NOT NULL,
 ordinal int NOT NULL, case_id char(64) NOT NULL,
 fullname nvarchar(2048) NOT NULL, method nvarchar(1024) NULL,
 result varchar(16) NOT NULL CHECK(result IN ('Passed','Failed','Skipped','Inconclusive')),
 duration_ms int NULL, digest char(64) NOT NULL,
 PRIMARY KEY(project_id,kind,run_id,revision,ordinal),
 UNIQUE(project_id,run_id,revision,case_id),
 FOREIGN KEY(project_id,kind,run_id,revision) REFERENCES kn.engineering_history(project_id,kind,id,revision));
