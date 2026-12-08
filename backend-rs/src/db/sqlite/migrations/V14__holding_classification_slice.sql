-- A member's own weights per sector or per country for a holding no provider covers
-- (PostgreSQL V167__holding_classification_slice).
CREATE TABLE IF NOT EXISTS holding_classification_slice (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    classification_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    percent TEXT NOT NULL,
    CONSTRAINT uk_holding_classification_slice_kind_label UNIQUE (classification_id, kind, label),
    CONSTRAINT ck_holding_classification_slice_kind CHECK (kind IN ('COUNTRY', 'SECTOR')),
    CONSTRAINT ck_holding_classification_slice_percent CHECK ((dec_cmp(percent, '0') > 0) AND (dec_cmp(percent, '100') <= 0)),
    CONSTRAINT holding_classification_slice_classification_id_fkey FOREIGN KEY (classification_id) REFERENCES holding_classification(id) ON DELETE CASCADE
);
