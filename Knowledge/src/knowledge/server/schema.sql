-- Install into a dedicated database. All IDs are scoped by project.
IF OBJECT_ID('kn.schema_version','U') IS NULL
BEGIN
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
CREATE TABLE kn.records(project_id int NOT NULL REFERENCES kn.projects(id), id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 kind varchar(16) NOT NULL CHECK(kind IN ('claims','evidence','relationships')), type nvarchar(128) NOT NULL,
 status varchar(40) NULL, lifecycle varchar(16) NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('active','retired','superseded')), successor nvarchar(300) COLLATE Latin1_General_100_BIN2 NULL, revision bigint NOT NULL, payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),
 digest char(64) NOT NULL, PRIMARY KEY(project_id,id));
CREATE INDEX IX_records_kind ON kn.records(project_id,kind,status) INCLUDE(type,revision,digest);
CREATE TABLE kn.record_links(project_id int NOT NULL, source_id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 target_id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL, relation varchar(24) NOT NULL,
 PRIMARY KEY NONCLUSTERED(project_id,source_id,target_id,relation),
 FOREIGN KEY(project_id,source_id) REFERENCES kn.records(project_id,id),
 FOREIGN KEY(project_id,target_id) REFERENCES kn.records(project_id,id));
CREATE INDEX IX_links_target ON kn.record_links(project_id,target_id,relation);
CREATE TABLE kn.revisions(project_id int NOT NULL, id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
 revision bigint NOT NULL, payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1), digest char(64) NOT NULL,
 actor int NULL REFERENCES kn.principals(id), legacy_payload nvarchar(max) NULL CHECK(legacy_payload IS NULL OR ISJSON(legacy_payload)=1), created_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
 PRIMARY KEY(project_id,id,revision), FOREIGN KEY(project_id,id) REFERENCES kn.records(project_id,id));
CREATE TABLE kn.proposals(project_id int NOT NULL REFERENCES kn.projects(id), id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 author int NOT NULL REFERENCES kn.principals(id), expected_generation bigint NOT NULL,
 state varchar(16) NOT NULL CHECK(state IN ('pending','approved','rejected')), payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),
 reviewer int NULL REFERENCES kn.principals(id), PRIMARY KEY(project_id,id));
CREATE TABLE kn.jobs(project_id int NOT NULL REFERENCES kn.projects(id), id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 author int NOT NULL REFERENCES kn.principals(id), kind varchar(24) NOT NULL, payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),
 state varchar(16) NOT NULL CHECK(state IN ('pending','running','done','dead')), attempts int NOT NULL DEFAULT 0,
 available_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(), lease_id uniqueidentifier NULL, lease_until datetime2 NULL,
 PRIMARY KEY(project_id,id));
CREATE INDEX IX_jobs_ready ON kn.jobs(state,available_at,lease_until,project_id,id);
CREATE TABLE kn.rules(id bigint IDENTITY PRIMARY KEY, organization_id int NOT NULL REFERENCES kn.organizations(id),
 project_id int NULL REFERENCES kn.projects(id), principal_id int NULL REFERENCES kn.principals(id),
 scope varchar(16) NOT NULL, digest char(64) NOT NULL, statement nvarchar(4000) NOT NULL, actor int NOT NULL REFERENCES kn.principals(id),
 CHECK((scope='organization' AND project_id IS NULL AND principal_id IS NULL) OR
 (scope='project' AND project_id IS NOT NULL AND principal_id IS NULL) OR
 (scope='personal' AND project_id IS NOT NULL AND principal_id IS NOT NULL)));
CREATE UNIQUE INDEX UX_rules ON kn.rules(organization_id,project_id,principal_id,scope,digest);
CREATE TABLE kn.audit(sequence bigint IDENTITY PRIMARY KEY, project_id int NOT NULL REFERENCES kn.projects(id),
 actor int NULL REFERENCES kn.principals(id), action varchar(40) NOT NULL, reference nvarchar(300) NOT NULL,
 created_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME());
CREATE INDEX IX_audit_project ON kn.audit(project_id,sequence);
CREATE TABLE kn.source_snapshots(project_id int PRIMARY KEY REFERENCES kn.projects(id),
 revision char(64) NOT NULL, [identity] char(64) NOT NULL, metadata nvarchar(max) NOT NULL CHECK(ISJSON(metadata)=1),
 captured_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME());
CREATE TABLE kn.source_files(project_id int NOT NULL REFERENCES kn.projects(id), path_digest char(64) NOT NULL,
 path nvarchar(max) NOT NULL, payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),
 observations nvarchar(max) NOT NULL CHECK(ISJSON(observations)=1), PRIMARY KEY(project_id,path_digest));
CREATE TABLE kn.migrations(project_id int PRIMARY KEY REFERENCES kn.projects(id), digest char(64) NOT NULL, row_count bigint NOT NULL);
CREATE TABLE kn.legacy_rows(project_id int NOT NULL REFERENCES kn.projects(id), table_name nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
 ordinal bigint NOT NULL, payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1), digest char(64) NOT NULL,
 PRIMARY KEY(project_id,table_name,ordinal));
INSERT INTO kn.schema_version VALUES(1);
END;
