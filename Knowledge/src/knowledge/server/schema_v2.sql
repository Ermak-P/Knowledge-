CREATE TABLE kn.migration_bindings(
 project_id int NOT NULL PRIMARY KEY REFERENCES kn.projects(id),
 source_identity char(64) COLLATE Latin1_General_100_BIN2 NOT NULL UNIQUE);
CREATE TABLE kn.claim_terms(
 project_id int NOT NULL, term char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 PRIMARY KEY(project_id,term,id),
 FOREIGN KEY(project_id,id) REFERENCES kn.records(project_id,id));
CREATE INDEX IX_claim_terms_id ON kn.claim_terms(project_id,id);
CREATE TABLE kn.claim_statements(
 project_id int NOT NULL, id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 statement_digest char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 PRIMARY KEY(project_id,id),
 FOREIGN KEY(project_id,id) REFERENCES kn.records(project_id,id));
CREATE INDEX IX_claim_statements_digest ON kn.claim_statements(project_id,statement_digest);
CREATE TABLE kn.source_observations(
 project_id int NOT NULL, path_digest char(64) NOT NULL, ordinal int NOT NULL,
 payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1), digest char(64) NOT NULL,
 PRIMARY KEY(project_id,path_digest,ordinal),
 FOREIGN KEY(project_id,path_digest) REFERENCES kn.source_files(project_id,path_digest));
CREATE TABLE kn.source_terms(
 project_id int NOT NULL, term char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 path_digest char(64) NOT NULL, ordinal int NOT NULL,
 PRIMARY KEY(project_id,term,path_digest,ordinal),
 FOREIGN KEY(project_id,path_digest,ordinal) REFERENCES kn.source_observations(project_id,path_digest,ordinal));
CREATE INDEX IX_source_terms_path ON kn.source_terms(project_id,path_digest,ordinal);
CREATE TABLE kn.claim_verifications(
 project_id int NOT NULL, id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 record_revision bigint NOT NULL, source_identity char(64) NOT NULL, source_revision char(64) NOT NULL,
 actor int NOT NULL REFERENCES kn.principals(id),
 verified_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
 PRIMARY KEY(project_id,id,record_revision),
 FOREIGN KEY(project_id,id) REFERENCES kn.records(project_id,id));
ALTER TABLE kn.jobs ADD last_error varchar(80) NULL;
