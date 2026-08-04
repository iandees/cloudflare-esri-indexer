ALTER TABLE layers ADD COLUMN extent_xmin REAL;
ALTER TABLE layers ADD COLUMN extent_ymin REAL;
ALTER TABLE layers ADD COLUMN extent_xmax REAL;
ALTER TABLE layers ADD COLUMN extent_ymax REAL;
ALTER TABLE layers ADD COLUMN bbox_xmin REAL;
ALTER TABLE layers ADD COLUMN bbox_ymin REAL;
ALTER TABLE layers ADD COLUMN bbox_xmax REAL;
ALTER TABLE layers ADD COLUMN bbox_ymax REAL;

ALTER TABLE services ADD COLUMN bbox_xmin REAL;
ALTER TABLE services ADD COLUMN bbox_ymin REAL;
ALTER TABLE services ADD COLUMN bbox_xmax REAL;
ALTER TABLE services ADD COLUMN bbox_ymax REAL;

CREATE INDEX idx_services_bbox ON services(bbox_xmin, bbox_ymin, bbox_xmax, bbox_ymax);

CREATE TABLE epsg_defs (
  wkid INTEGER PRIMARY KEY,
  proj4_def TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
