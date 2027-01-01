-- Fresh schema only. The operator supplies an existing SQL Server database.
CREATE TABLE kn.schema_version(version int NOT NULL PRIMARY KEY);

CREATE TABLE kn.organizations(id int IDENTITY PRIMARY KEY, name nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL UNIQUE);

CREATE TABLE kn.projects(id int IDENTITY CONSTRAINT PK_kn_projects PRIMARY KEY CLUSTERED, organization_id int NOT NULL REFERENCES kn.organizations(id),
 name nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL UNIQUE, generation bigint NOT NULL DEFAULT 0);

CREATE TABLE kn.principals(id int IDENTITY PRIMARY KEY, name nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL UNIQUE);

CREATE TABLE kn.tokens(digest char(64) COLLATE Latin1_General_100_BIN2 PRIMARY KEY, principal_id int NOT NULL REFERENCES kn.principals(id),
 expires_at datetime2 NOT NULL, revoked bit NOT NULL DEFAULT 0);

CREATE TABLE kn.organization_admins(organization_id int NOT NULL REFERENCES kn.organizations(id), principal_id int NOT NULL REFERENCES kn.principals(id), PRIMARY KEY(organization_id,principal_id));

CREATE TABLE kn.memberships(project_id int NOT NULL REFERENCES kn.projects(id), principal_id int NOT NULL REFERENCES kn.principals(id),
 role varchar(16) NOT NULL CHECK(role IN ('reader','contributor','reviewer','admin')), PRIMARY KEY(project_id,principal_id));

CREATE TABLE kn.review_batches(
 project_id int NOT NULL REFERENCES kn.projects(id), id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 author int NOT NULL REFERENCES kn.principals(id), expected_generation bigint NOT NULL,
 state varchar(16) NOT NULL CHECK(state IN ('pending','approved','rejected')),
 payload nvarchar(max) NULL CHECK(payload IS NULL OR ISJSON(payload)=1), archive_payload varbinary(max) NULL, reviewer int NULL REFERENCES kn.principals(id),
 PRIMARY KEY(project_id,id),
 CHECK((state='pending' AND payload IS NOT NULL AND archive_payload IS NULL) OR (state IN ('approved','rejected') AND payload IS NULL AND archive_payload IS NOT NULL)));

CREATE TABLE kn.review_details(
 project_id int NOT NULL, review_key int IDENTITY(1,1) NOT NULL,
 review_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 reason nvarchar(max) NOT NULL, source nvarchar(max) NOT NULL CHECK(ISJSON(source)=1 OR source=N'null'),
 PRIMARY KEY(project_id,review_key), UNIQUE(project_id,review_id),
 FOREIGN KEY(project_id,review_id) REFERENCES kn.review_batches(project_id,id));

CREATE TABLE kn.revisions(project_id int NOT NULL REFERENCES kn.projects(id), id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 revision bigint NOT NULL, payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1), digest char(64) NOT NULL,
 actor int NULL REFERENCES kn.principals(id), created_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
 review_key int NULL, lifecycle varchar(16) NULL, successor nvarchar(300) COLLATE Latin1_General_100_BIN2 NULL,
 PRIMARY KEY(project_id,id,revision), FOREIGN KEY(project_id,review_key) REFERENCES kn.review_details(project_id,review_key),
 CHECK((review_key IS NULL AND lifecycle IS NULL AND successor IS NULL) OR
       (review_key IS NOT NULL AND lifecycle IS NOT NULL AND lifecycle IN ('active','retired','superseded') AND
        ((lifecycle='superseded' AND successor IS NOT NULL) OR (lifecycle<>'superseded' AND successor IS NULL)))));

CREATE TABLE kn.proposals(project_id int NOT NULL REFERENCES kn.projects(id), id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 author int NOT NULL REFERENCES kn.principals(id), expected_generation bigint NOT NULL,
 state varchar(16) NOT NULL CHECK(state IN ('pending','approved','rejected')), payload nvarchar(max) NULL CHECK(payload IS NULL OR ISJSON(payload)=1), archive_payload varbinary(max) NULL,
 reviewer int NULL REFERENCES kn.principals(id), PRIMARY KEY(project_id,id),
 CHECK((state='pending' AND payload IS NOT NULL AND archive_payload IS NULL) OR (state IN ('approved','rejected') AND payload IS NULL AND archive_payload IS NOT NULL)));

CREATE TABLE kn.jobs(project_id int NOT NULL REFERENCES kn.projects(id), id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 author int NOT NULL REFERENCES kn.principals(id), kind varchar(24) NOT NULL, payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),
 state varchar(16) NOT NULL CHECK(state IN ('pending','running','done','dead')), attempts int NOT NULL DEFAULT 0,
 available_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(), lease_id uniqueidentifier NULL, lease_until datetime2 NULL,
 last_error varchar(80) NULL, result nvarchar(max) NULL CHECK(result IS NULL OR ISJSON(result)=1), finished_at datetime2 NULL,
 PRIMARY KEY(project_id,id));

CREATE TABLE kn.rules(id bigint IDENTITY PRIMARY KEY, organization_id int NOT NULL REFERENCES kn.organizations(id),
 project_id int NULL REFERENCES kn.projects(id), principal_id int NULL REFERENCES kn.principals(id),
 scope varchar(16) NOT NULL, digest char(64) NOT NULL, statement nvarchar(4000) NOT NULL, actor int NOT NULL REFERENCES kn.principals(id),
 CHECK((scope='organization' AND project_id IS NULL AND principal_id IS NULL) OR
 (scope='project' AND project_id IS NOT NULL AND principal_id IS NULL) OR
 (scope='personal' AND project_id IS NOT NULL AND principal_id IS NOT NULL)));

CREATE TABLE kn.audit(sequence bigint IDENTITY PRIMARY KEY, project_id int NOT NULL REFERENCES kn.projects(id),
 actor int NULL REFERENCES kn.principals(id), action varchar(40) NOT NULL, reference nvarchar(300) NOT NULL,
 created_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME());

CREATE TABLE kn.source_snapshots(project_id int PRIMARY KEY REFERENCES kn.projects(id),
 revision char(64) NOT NULL, [identity] char(64) NOT NULL, metadata nvarchar(max) NOT NULL CHECK(ISJSON(metadata)=1),
 captured_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME());

CREATE TABLE kn.document_scopes(project_id int PRIMARY KEY REFERENCES kn.projects(id),payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1));

CREATE TABLE kn.documents(project_id int NOT NULL REFERENCES kn.projects(id), id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 version bigint NOT NULL, snapshot char(64) NULL, state varchar(16) NOT NULL CHECK(state IN ('available','unverified','deleted')),
 metadata nvarchar(max) NOT NULL CHECK(ISJSON(metadata)=1), PRIMARY KEY(project_id,id));

CREATE TABLE kn.document_terms(project_id int NOT NULL, term binary(32) NOT NULL,
 id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL, PRIMARY KEY(project_id,term,id), FOREIGN KEY(project_id,id) REFERENCES kn.documents(project_id,id));

CREATE TABLE kn.semantic_graphs(project_id int NOT NULL REFERENCES kn.projects(id), scope char(64) NOT NULL,
 source_identity char(64) NOT NULL, metadata nvarchar(max) NOT NULL CHECK(ISJSON(metadata)=1), digest char(64) NOT NULL,
 solution_key char(64) NOT NULL,
 target_framework AS (CONVERT(nvarchar(128),JSON_VALUE(metadata,'$.target')) COLLATE Latin1_General_100_BIN2) PERSISTED,
 build_configuration AS (CONVERT(nvarchar(128),JSON_VALUE(metadata,'$.configuration')) COLLATE Latin1_General_100_BIN2) PERSISTED,
 PRIMARY KEY(project_id,scope));

CREATE TABLE kn.semantic_graph_summary(
 project_id int NOT NULL, scope char(64) NOT NULL,
 header_digest char(64) NOT NULL, summary nvarchar(max) NOT NULL CHECK(ISJSON(summary)=1),
 summary_digest char(64) NOT NULL, manifest_digest char(64) NOT NULL,
 PRIMARY KEY(project_id,scope), FOREIGN KEY(project_id,scope) REFERENCES kn.semantic_graphs(project_id,scope));

CREATE TABLE kn.semantic_files(
 project_id int NOT NULL, scope char(64) NOT NULL, file_id int NOT NULL,
 path nvarchar(max) NOT NULL, blob varchar(64) NOT NULL, content_hash char(71) NOT NULL,
 PRIMARY KEY(project_id,scope,file_id),
 FOREIGN KEY(project_id,scope) REFERENCES kn.semantic_graphs(project_id,scope));

CREATE TABLE kn.semantic_nodes(project_id int NOT NULL, scope char(64) NOT NULL, id char(64) NOT NULL,
 payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL, PRIMARY KEY(project_id,scope,id),
 FOREIGN KEY(project_id,scope) REFERENCES kn.semantic_graphs(project_id,scope));

CREATE TABLE kn.semantic_names(project_id int NOT NULL, scope char(64) NOT NULL, term binary(32) NOT NULL, id char(64) NOT NULL,
 PRIMARY KEY(project_id,scope,term,id), FOREIGN KEY(project_id,scope,id) REFERENCES kn.semantic_nodes(project_id,scope,id));

CREATE TABLE kn.semantic_node_ids(
 project_id int NOT NULL, scope char(64) NOT NULL, node_key int NOT NULL CHECK(node_key>0),
 node_hash char(64) NOT NULL, public_id varchar(68) COLLATE Latin1_General_100_BIN2 NOT NULL,
 PRIMARY KEY(project_id,scope,node_key), UNIQUE(project_id,scope,node_hash),
 FOREIGN KEY(project_id,scope,node_hash) REFERENCES kn.semantic_nodes(project_id,scope,id));

CREATE TABLE kn.semantic_edges(
 project_id int NOT NULL, scope char(64) NOT NULL, ordinal bigint NOT NULL CHECK(ordinal>=0),
 source_key int NOT NULL, target_key int NOT NULL, kind tinyint NOT NULL CHECK(kind BETWEEN 0 AND 8),
 file_id int NOT NULL, line int NOT NULL CHECK(line>0), [column] int NOT NULL CHECK([column]>0),
 digest binary(32) NOT NULL, PRIMARY KEY(project_id,scope,ordinal),
 FOREIGN KEY(project_id,scope,source_key) REFERENCES kn.semantic_node_ids(project_id,scope,node_key),
 FOREIGN KEY(project_id,scope,target_key) REFERENCES kn.semantic_node_ids(project_id,scope,node_key),
 FOREIGN KEY(project_id,scope,file_id) REFERENCES kn.semantic_files(project_id,scope,file_id));

CREATE TABLE kn.semantic_di(project_id int NOT NULL, scope char(64) NOT NULL, id char(64) NOT NULL,
 payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1), PRIMARY KEY(project_id,scope,id),
 FOREIGN KEY(project_id,scope) REFERENCES kn.semantic_graphs(project_id,scope));

CREATE TABLE kn.semantic_di_links(project_id int NOT NULL,scope char(64) NOT NULL,node char(64) NOT NULL,id char(64) NOT NULL,
 PRIMARY KEY(project_id,scope,node,id), FOREIGN KEY(project_id,scope,id) REFERENCES kn.semantic_di(project_id,scope,id));

CREATE TABLE kn.lesson_admissions(project_id int NOT NULL REFERENCES kn.projects(id),id char(64) NOT NULL,proposal char(64) NOT NULL,PRIMARY KEY(project_id,id));

CREATE TABLE kn.source_checkpoints(project_id int NOT NULL,job_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 path_digest char(64) NOT NULL,source_identity char(64) NOT NULL,payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL,
 PRIMARY KEY(project_id,job_id,path_digest), FOREIGN KEY(project_id,job_id) REFERENCES kn.jobs(project_id,id));

CREATE TABLE kn.engineering_history(project_id int NOT NULL REFERENCES kn.projects(id),kind varchar(16) NOT NULL,
 id nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,revision bigint NOT NULL,origin varchar(12) NOT NULL,
 payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL, payload_digest char(64) NOT NULL, wire_bytes int NOT NULL, PRIMARY KEY(project_id,kind,id,revision));

CREATE TABLE kn.job_receipts(
 project_id int NOT NULL REFERENCES kn.projects(id),
 id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 author int NOT NULL REFERENCES kn.principals(id),
 kind varchar(24) NOT NULL,
 request_digest binary(32) NOT NULL,
 attempts int NOT NULL,
 result nvarchar(max) NULL CHECK(result IS NULL OR ISJSON(result)=1),
 finished_at datetime2 NOT NULL,
 PRIMARY KEY(project_id,id));

CREATE TABLE kn.document_bodies(
 project_id int NOT NULL REFERENCES kn.projects(id),
 content_hash char(71) NOT NULL,
 content nvarchar(max) NOT NULL, utf16_hash binary(32) NOT NULL, char_count int NOT NULL,
 PRIMARY KEY(project_id,content_hash));

CREATE TABLE kn.source_partitions(project_id int NOT NULL REFERENCES kn.projects(id),partition_key binary(32) NOT NULL,
 path nvarchar(max) NOT NULL, PRIMARY KEY(project_id,partition_key));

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

CREATE TABLE kn.records(project_id int NOT NULL REFERENCES kn.projects(id), id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 kind varchar(16) NOT NULL CHECK(kind IN ('claims','evidence','relationships')), type nvarchar(128) NOT NULL,
 status varchar(40) NULL, lifecycle varchar(16) NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('active','retired','superseded')), successor nvarchar(300) COLLATE Latin1_General_100_BIN2 NULL, revision bigint NOT NULL, PRIMARY KEY(project_id,id),
 FOREIGN KEY(project_id,id,revision) REFERENCES kn.revisions(project_id,id,revision));

CREATE TABLE kn.record_links(project_id int NOT NULL, source_id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 target_id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL, relation varchar(24) NOT NULL,
 PRIMARY KEY NONCLUSTERED(project_id,source_id,target_id,relation),
 FOREIGN KEY(project_id,source_id) REFERENCES kn.records(project_id,id),
 FOREIGN KEY(project_id,target_id) REFERENCES kn.records(project_id,id));

CREATE TABLE kn.source_files(project_id int NOT NULL REFERENCES kn.projects(id), path_digest char(64) NOT NULL,
 path nvarchar(max) NOT NULL, payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),
 field_mask int NOT NULL, primary_blob varchar(64) NULL, content_hash varchar(71) NULL, byte_count bigint NULL,
 partition_key binary(32) NULL, analysis_status varchar(32) NULL, PRIMARY KEY(project_id,path_digest),
 FOREIGN KEY(project_id,partition_key) REFERENCES kn.source_partitions(project_id,partition_key));

CREATE TABLE kn.claim_terms(
 project_id int NOT NULL, term binary(32) NOT NULL,
 id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 PRIMARY KEY(project_id,term,id),
 FOREIGN KEY(project_id,id) REFERENCES kn.records(project_id,id));

CREATE TABLE kn.claim_statements(
 project_id int NOT NULL, id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 statement_digest char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 PRIMARY KEY(project_id,id),
 FOREIGN KEY(project_id,id) REFERENCES kn.records(project_id,id));

CREATE TABLE kn.source_observations(
 project_id int NOT NULL, path_digest char(64) NOT NULL, ordinal int NOT NULL,
 line int NOT NULL, statement nvarchar(max) NOT NULL, category varchar(64) NOT NULL, unsupported bit NOT NULL, digest char(64) NOT NULL,
 PRIMARY KEY(project_id,path_digest,ordinal),
 FOREIGN KEY(project_id,path_digest) REFERENCES kn.source_files(project_id,path_digest));

CREATE TABLE kn.source_terms(
 project_id int NOT NULL, term binary(32) NOT NULL,
 path_digest char(64) NOT NULL, ordinal int NOT NULL,
 PRIMARY KEY(project_id,term,path_digest,ordinal),
 FOREIGN KEY(project_id,path_digest,ordinal) REFERENCES kn.source_observations(project_id,path_digest,ordinal));

CREATE TABLE kn.claim_verifications(
 project_id int NOT NULL, id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 record_revision bigint NOT NULL, source_identity char(64) NOT NULL, source_revision char(64) NOT NULL,
 actor int NOT NULL REFERENCES kn.principals(id),
 verified_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
 PRIMARY KEY(project_id,id,record_revision),
 FOREIGN KEY(project_id,id) REFERENCES kn.records(project_id,id));

CREATE TABLE kn.document_versions(project_id int NOT NULL, snapshot char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL, version bigint NOT NULL, content_hash char(71) NOT NULL,
 metadata nvarchar(max) NOT NULL CHECK(ISJSON(metadata)=1),
 PRIMARY KEY(project_id,snapshot), UNIQUE(project_id,id,version), FOREIGN KEY(project_id,id) REFERENCES kn.documents(project_id,id),
 FOREIGN KEY(project_id,content_hash) REFERENCES kn.document_bodies(project_id,content_hash));

CREATE TABLE kn.evidence_paths(project_id int NOT NULL, id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 path_digest char(64) NOT NULL, PRIMARY KEY(project_id,id), FOREIGN KEY(project_id,id) REFERENCES kn.records(project_id,id));

CREATE TABLE kn.engineering_current(project_id int NOT NULL REFERENCES kn.projects(id),kind varchar(16) NOT NULL,
 id nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,revision bigint NOT NULL, status varchar(16) NULL,
 PRIMARY KEY(project_id,kind,id),
 FOREIGN KEY(project_id,kind,id,revision) REFERENCES kn.engineering_history(project_id,kind,id,revision));

CREATE TABLE kn.engineering_terms(project_id int NOT NULL,kind varchar(16) NOT NULL,term binary(32) NOT NULL,
 id nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,PRIMARY KEY(project_id,kind,term,id),
 FOREIGN KEY(project_id,kind,id) REFERENCES kn.engineering_current(project_id,kind,id));

CREATE TABLE kn.document_review_progress(project_id int NOT NULL,snapshot char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 next_offset int NOT NULL,complete bit NOT NULL, PRIMARY KEY(project_id,snapshot),FOREIGN KEY(project_id,snapshot) REFERENCES kn.document_versions(project_id,snapshot));

CREATE TABLE kn.document_review_receipts(project_id int NOT NULL,snapshot char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 start_offset int NOT NULL,end_offset int NOT NULL,digest char(64) NOT NULL,result nvarchar(max) NOT NULL CHECK(ISJSON(result)=1),
 PRIMARY KEY(project_id,snapshot,start_offset),FOREIGN KEY(project_id,snapshot) REFERENCES kn.document_review_progress(project_id,snapshot));

CREATE TABLE kn.document_findings(project_id int NOT NULL,snapshot char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 statement_digest char(64) NOT NULL, PRIMARY KEY(project_id,snapshot,statement_digest),FOREIGN KEY(project_id,snapshot) REFERENCES kn.document_review_progress(project_id,snapshot));

CREATE INDEX IX_links_target ON kn.record_links(project_id,target_id,relation);

CREATE UNIQUE INDEX UX_rules ON kn.rules(organization_id,project_id,principal_id,scope,digest);

CREATE INDEX IX_audit_project ON kn.audit(project_id,sequence);

CREATE INDEX IX_claim_terms_id ON kn.claim_terms(project_id,id);

CREATE INDEX IX_claim_statements_digest ON kn.claim_statements(project_id,statement_digest);

CREATE INDEX IX_source_terms_path ON kn.source_terms(project_id,path_digest,ordinal);

CREATE INDEX IX_review_batches_state ON kn.review_batches(project_id,state,id);

CREATE INDEX IX_document_terms_id ON kn.document_terms(project_id,id);

CREATE INDEX IX_semantic_from ON kn.semantic_edges(project_id,scope,source_key,ordinal) INCLUDE(target_key,kind,file_id,line,[column],digest);

CREATE INDEX IX_semantic_to ON kn.semantic_edges(project_id,scope,target_key,ordinal) INCLUDE(source_key,kind,file_id,line,[column],digest);

CREATE INDEX IX_evidence_paths ON kn.evidence_paths(project_id,path_digest,id);

CREATE INDEX IX_engineering_terms_id ON kn.engineering_terms(project_id,kind,id);

CREATE INDEX IX_job_receipts_author ON kn.job_receipts(project_id,author,finished_at DESC,id);

CREATE INDEX IX_records_kind ON kn.records(project_id,kind,status) INCLUDE(type,revision,lifecycle);

CREATE INDEX IX_jobs_ready ON kn.jobs(state,available_at,lease_until,project_id,id) WHERE state IN ('pending','running');

CREATE INDEX IX_jobs_compaction ON kn.jobs(finished_at,project_id,id) WHERE state='done';

CREATE INDEX IX_source_files_partition ON kn.source_files(project_id,partition_key);

CREATE INDEX IX_semantic_selection ON kn.semantic_graphs(project_id,source_identity,target_framework,build_configuration,solution_key);

EXEC(N'CREATE VIEW kn.records_data AS SELECT r.*,h.payload,h.digest FROM kn.records r JOIN kn.revisions h ON h.project_id=r.project_id AND h.id=r.id AND h.revision=r.revision');

EXEC(N'CREATE VIEW kn.document_data AS SELECT d.*,v.content_hash FROM kn.documents d JOIN kn.document_versions v ON v.project_id=d.project_id AND v.snapshot=d.snapshot COLLATE Latin1_General_100_BIN2 AND v.id=d.id AND v.version=d.version');

EXEC(N'CREATE VIEW kn.engineering_current_data AS SELECT r.project_id,r.kind,r.id,r.revision,r.status,h.origin,h.payload,h.digest,h.payload_digest,h.wire_bytes FROM kn.engineering_current r JOIN kn.engineering_history h ON h.project_id=r.project_id AND h.kind=r.kind AND h.id=r.id AND h.revision=r.revision');

INSERT INTO kn.schema_version VALUES(9);
