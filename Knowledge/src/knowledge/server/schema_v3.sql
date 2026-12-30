CREATE TABLE kn.review_batches(
 project_id int NOT NULL REFERENCES kn.projects(id), id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 author int NOT NULL REFERENCES kn.principals(id), expected_generation bigint NOT NULL,
 state varchar(16) NOT NULL CHECK(state IN ('pending','approved','rejected')),
 payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1), reviewer int NULL REFERENCES kn.principals(id),
 PRIMARY KEY(project_id,id));
CREATE INDEX IX_review_batches_state ON kn.review_batches(project_id,state,id);
CREATE TABLE kn.legacy_inbox(
 project_id int NOT NULL REFERENCES kn.projects(id), id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 legacy_status varchar(16) NOT NULL, payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),
 digest char(64) NOT NULL, decision varchar(16) NULL CHECK(decision IN ('submitted','dismissed')),
 proposal char(64) NULL, decided_by int NULL REFERENCES kn.principals(id), PRIMARY KEY(project_id,id));
CREATE INDEX IX_legacy_inbox_pending ON kn.legacy_inbox(project_id,decision,id);
CREATE TABLE kn.document_scopes(project_id int PRIMARY KEY REFERENCES kn.projects(id),payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1));
CREATE TABLE kn.documents(project_id int NOT NULL REFERENCES kn.projects(id), id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 version bigint NOT NULL, snapshot char(64) NULL, state varchar(16) NOT NULL CHECK(state IN ('available','unverified','deleted')),
 metadata nvarchar(max) NOT NULL CHECK(ISJSON(metadata)=1), PRIMARY KEY(project_id,id));
CREATE TABLE kn.document_versions(project_id int NOT NULL, snapshot char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL, version bigint NOT NULL, content_hash char(71) NOT NULL,
 metadata nvarchar(max) NOT NULL CHECK(ISJSON(metadata)=1), content nvarchar(max) NOT NULL,
 PRIMARY KEY(project_id,snapshot), UNIQUE(project_id,id,version), FOREIGN KEY(project_id,id) REFERENCES kn.documents(project_id,id));
CREATE TABLE kn.document_terms(project_id int NOT NULL, term char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL, PRIMARY KEY(project_id,term,id), FOREIGN KEY(project_id,id) REFERENCES kn.documents(project_id,id));
CREATE INDEX IX_document_terms_id ON kn.document_terms(project_id,id);
CREATE TABLE kn.semantic_graphs(project_id int NOT NULL REFERENCES kn.projects(id), scope char(64) NOT NULL,
 source_identity char(64) NOT NULL, metadata nvarchar(max) NOT NULL CHECK(ISJSON(metadata)=1), digest char(64) NOT NULL,
 PRIMARY KEY(project_id,scope));
CREATE TABLE kn.semantic_nodes(project_id int NOT NULL, scope char(64) NOT NULL, id char(64) NOT NULL,
 payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL, PRIMARY KEY(project_id,scope,id),
 FOREIGN KEY(project_id,scope) REFERENCES kn.semantic_graphs(project_id,scope));
CREATE TABLE kn.semantic_names(project_id int NOT NULL, scope char(64) NOT NULL, term char(64) NOT NULL, id char(64) NOT NULL,
 PRIMARY KEY(project_id,scope,term,id), FOREIGN KEY(project_id,scope,id) REFERENCES kn.semantic_nodes(project_id,scope,id));
CREATE TABLE kn.semantic_edges(project_id int NOT NULL, scope char(64) NOT NULL, ordinal bigint NOT NULL, source_id char(64) NOT NULL,target_id char(64) NOT NULL,
 payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL, PRIMARY KEY(project_id,scope,ordinal),
 FOREIGN KEY(project_id,scope,source_id) REFERENCES kn.semantic_nodes(project_id,scope,id), FOREIGN KEY(project_id,scope,target_id) REFERENCES kn.semantic_nodes(project_id,scope,id));
CREATE INDEX IX_semantic_from ON kn.semantic_edges(project_id,scope,source_id,ordinal);
CREATE INDEX IX_semantic_to ON kn.semantic_edges(project_id,scope,target_id,ordinal);
CREATE TABLE kn.semantic_di(project_id int NOT NULL, scope char(64) NOT NULL, id char(64) NOT NULL,
 payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL, PRIMARY KEY(project_id,scope,id),
 FOREIGN KEY(project_id,scope) REFERENCES kn.semantic_graphs(project_id,scope));
CREATE TABLE kn.semantic_di_links(project_id int NOT NULL,scope char(64) NOT NULL,node char(64) NOT NULL,id char(64) NOT NULL,
 PRIMARY KEY(project_id,scope,node,id), FOREIGN KEY(project_id,scope,id) REFERENCES kn.semantic_di(project_id,scope,id));
CREATE TABLE kn.migration_activations(project_id int PRIMARY KEY REFERENCES kn.projects(id),digest char(64) NOT NULL);
ALTER TABLE kn.jobs ADD result nvarchar(max) NULL CHECK(result IS NULL OR ISJSON(result)=1);
CREATE TABLE kn.lesson_admissions(project_id int NOT NULL REFERENCES kn.projects(id),id char(64) NOT NULL,proposal char(64) NOT NULL,PRIMARY KEY(project_id,id));
CREATE TABLE kn.evidence_paths(project_id int NOT NULL, id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 path_digest char(64) NOT NULL, PRIMARY KEY(project_id,id), FOREIGN KEY(project_id,id) REFERENCES kn.records(project_id,id));
CREATE INDEX IX_evidence_paths ON kn.evidence_paths(project_id,path_digest,id);
CREATE TABLE kn.source_checkpoints(project_id int NOT NULL,job_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 path_digest char(64) NOT NULL,source_identity char(64) NOT NULL,payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL,
 PRIMARY KEY(project_id,job_id,path_digest), FOREIGN KEY(project_id,job_id) REFERENCES kn.jobs(project_id,id));
