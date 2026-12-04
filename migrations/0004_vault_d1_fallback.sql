-- Optional R2 fallback: store uploaded resumes up to 750 KB directly in D1 when R2 is not yet enabled.
ALTER TABLE resumes ADD COLUMN file_base64 TEXT DEFAULT '';
