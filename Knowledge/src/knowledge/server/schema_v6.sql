-- Body identity is scoped to the project. Individual Confluence versions,
-- their metadata and their review receipts remain separate.
CREATE TABLE kn.document_bodies(
 project_id int NOT NULL REFERENCES kn.projects(id),
 content_hash char(71) NOT NULL,
 content nvarchar(max) NOT NULL,
 PRIMARY KEY(project_id,content_hash));

-- File identity is local to one graph configuration/snapshot; path metadata
-- is stored once even when many symbols and relationships cite that file.
CREATE TABLE kn.semantic_files(
 project_id int NOT NULL, scope char(64) NOT NULL, file_id int NOT NULL,
 path nvarchar(max) NOT NULL, blob varchar(64) NOT NULL, content_hash char(71) NOT NULL,
 PRIMARY KEY(project_id,scope,file_id),
 FOREIGN KEY(project_id,scope) REFERENCES kn.semantic_graphs(project_id,scope));
