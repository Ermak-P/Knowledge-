ALTER TABLE kn.migrations ADD archive_name nvarchar(128) NULL, archive_sha256 char(64) NULL;
ALTER TABLE kn.jobs ADD finished_at datetime2 NULL;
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
CREATE INDEX IX_job_receipts_author ON kn.job_receipts(project_id,author,finished_at DESC,id);
