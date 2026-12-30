CREATE TABLE kn.engineering_current(project_id int NOT NULL REFERENCES kn.projects(id),kind varchar(16) NOT NULL,
 id nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,revision bigint NOT NULL,origin varchar(12) NOT NULL,
 status varchar(16) NULL,payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL,
 PRIMARY KEY(project_id,kind,id));
CREATE TABLE kn.engineering_history(project_id int NOT NULL REFERENCES kn.projects(id),kind varchar(16) NOT NULL,
 id nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,revision bigint NOT NULL,origin varchar(12) NOT NULL,
 payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL,PRIMARY KEY(project_id,kind,id,revision));
CREATE TABLE kn.engineering_terms(project_id int NOT NULL,kind varchar(16) NOT NULL,term char(64) NOT NULL,
 id nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,PRIMARY KEY(project_id,kind,term,id),
 FOREIGN KEY(project_id,kind,id) REFERENCES kn.engineering_current(project_id,kind,id));
CREATE INDEX IX_engineering_terms_id ON kn.engineering_terms(project_id,kind,id);
CREATE TABLE kn.engineering_activations(project_id int PRIMARY KEY REFERENCES kn.projects(id),digest char(64) NOT NULL);
CREATE TABLE kn.legacy_operational(project_id int NOT NULL REFERENCES kn.projects(id),id char(64) NOT NULL,
 payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL,decision varchar(16) NULL,
 PRIMARY KEY(project_id,id));
CREATE TABLE kn.document_review_progress(project_id int NOT NULL,snapshot char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 next_offset int NOT NULL,complete bit NOT NULL, PRIMARY KEY(project_id,snapshot),FOREIGN KEY(project_id,snapshot) REFERENCES kn.document_versions(project_id,snapshot));
CREATE TABLE kn.document_review_receipts(project_id int NOT NULL,snapshot char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 start_offset int NOT NULL,end_offset int NOT NULL,digest char(64) NOT NULL,result nvarchar(max) NOT NULL CHECK(ISJSON(result)=1),
 PRIMARY KEY(project_id,snapshot,start_offset),FOREIGN KEY(project_id,snapshot) REFERENCES kn.document_review_progress(project_id,snapshot));
CREATE TABLE kn.document_findings(project_id int NOT NULL,snapshot char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
 statement_digest char(64) NOT NULL, PRIMARY KEY(project_id,snapshot,statement_digest),FOREIGN KEY(project_id,snapshot) REFERENCES kn.document_review_progress(project_id,snapshot));
