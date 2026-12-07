-- Extra rows for the rehearsal, so that every area the verification covers holds data.
-- Runs only in the throwaway source database, after the demo seed.
BEGIN;
UPDATE companies SET "logoKey" = 'logos/rehearsal-logo.png';
INSERT INTO site_inventory (id, "companyId", "siteId", "materialName", "unitOfMeasure", "currentQuantity", "updatedAt")
  SELECT 'reh-inv-' || n, s."companyId", s.id, 'Rehearsal material ' || n, 'bag', n * 12.5, now() FROM (SELECT * FROM job_sites LIMIT 1) s, generate_series(1, 5) n;
INSERT INTO inventory_transactions (id, "companyId", "siteId", "inventoryId", type, quantity, "unitOfMeasure")
  SELECT 'reh-itx-' || id, "companyId", "siteId", id, (enum_range(NULL::"InventoryTxType"))[1], "currentQuantity", 'bag' FROM site_inventory;
INSERT INTO consultant_assignments (id, "companyId", "projectId", "userId", "consultantType", "updatedAt")
  SELECT 'reh-ca-1', p."companyId", p.id, u.id, (enum_range(NULL::"ConsultantType"))[1], now()
  FROM (SELECT * FROM projects LIMIT 1) p, (SELECT * FROM users ORDER BY email LIMIT 1) u;
INSERT INTO delivery_photos (id, "deliveryRecordId", "companyId", "fileUrl", "fileKey", "fileName", "fileSizeBytes", "uploadedById")
  SELECT 'reh-dp-' || n, d.id, d."companyId", '/uploads/photos/reh-' || n || '.jpg', 'photos/reh-' || n || '.jpg', 'photo.jpg', 0, d."receivedById"
  FROM (SELECT * FROM delivery_records ORDER BY id LIMIT 1) d, generate_series(1, 6) n;
INSERT INTO delivery_documents (id, "deliveryRecordId", "companyId", "fileUrl", "fileKey", "fileName", "fileSizeBytes", "fileType", "uploadedById")
  SELECT 'reh-dd-1', id, "companyId", '/uploads/documents/reh-1.pdf', 'documents/reh-1.pdf', 'note.pdf', 0, 'application/pdf', "receivedById" FROM delivery_records ORDER BY id LIMIT 1;
INSERT INTO instruction_attachments (id, "instructionId", "companyId", "fileUrl", "fileKey", "fileName", "fileSizeBytes", "fileType", "uploadedById")
  SELECT 'reh-ia-1', i.id, i."companyId", '/uploads/instructions/reh-1.pdf', 'instructions/reh-1.pdf', 'detail.pdf', 0, 'application/pdf', u.id
  FROM (SELECT * FROM consultant_instructions ORDER BY id LIMIT 1) i, (SELECT id FROM users ORDER BY email LIMIT 1) u;
INSERT INTO daily_reports (id, "companyId", "projectId", "siteId", "reportDate", "reportNumber", revision, content, "preparedById", "pdfFileKey", "updatedAt")
  SELECT 'reh-dr-1', s."companyId", s."projectId", s.id, '2020-01-02', 9001, 1, '{"note":"Überprüfung – ✓"}', u.id, 'daily-reports/reh/pdf-1.pdf', now()
  FROM (SELECT * FROM job_sites LIMIT 1) s, (SELECT id FROM users ORDER BY email LIMIT 1) u;
INSERT INTO daily_report_photos (id, "companyId", "dailyReportId", "fileKey", "fileName", "fileType", "fileSizeBytes", sha256, "uploadedById")
  SELECT 'reh-rp-' || n, "companyId", id, 'daily-reports/reh/photos/' || n || '.jpg', 'p.jpg', 'image/jpeg', 0, '', "preparedById" FROM daily_reports, generate_series(1, 3) n WHERE id = 'reh-dr-1';
INSERT INTO daily_report_revisions (id, "companyId", "dailyReportId", revision, content, "contentSchemaVersion", photos, "pdfFileKey", "contentHash", "finalisedById", "finalisedAt")
  SELECT 'reh-rr-1', "companyId", id, 1, content, 1, '[{"photoId":"x","fileKey":"daily-reports/reh/photos/only-in-revision.jpg","caption":"earlier"}]', "pdfFileKey", 'h', "preparedById", now() FROM daily_reports WHERE id = 'reh-dr-1';
COMMIT;
