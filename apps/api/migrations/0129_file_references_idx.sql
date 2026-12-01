-- no-transaction
-- La pasada de archivos huérfanos de la retención (modules/retention.ts) corre en cada barrido y pregunta, por cada
-- archivo sin purgar, quién lo referencia: documents, template_documents, agreements, negotiations e identity_captures
-- por file_id. Ninguna de esas columnas tenía índice, así que cada pasada recorría las tablas enteras (auditoría,
-- F2-33). CONCURRENTLY: documents y agreements son grandes y reciben escrituras todo el tiempo.
CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_file_idx ON documents (file_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS template_documents_file_idx ON template_documents (file_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS agreements_file_idx ON agreements (file_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS negotiations_file_idx ON negotiations (file_id) WHERE file_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS identity_captures_file_idx ON identity_captures (file_id);
