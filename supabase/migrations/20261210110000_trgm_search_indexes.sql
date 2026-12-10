-- Index trigram (pg_trgm) untuk pencarian teks `ilike '%kata%'`.
--
-- Hampir semua kotak pencarian di list (MR, PR, PO, SPB, DO, barang, vendor,
-- customer, dll) memakai `.or(kolom.ilike.%kata%)`. Index B-tree biasa tidak
-- bisa dipakai untuk pola yang diawali `%`, jadi tanpa index ini setiap
-- pencarian = seq scan seluruh tabel. GIN + gin_trgm_ops bisa dipakai untuk
-- ILIKE '%kata%' (efektif mulai 3 karakter), dan beberapa kolom dalam satu
-- `.or()` digabung planner lewat BitmapOr.
--
-- Index hanya dibuat kalau tabel & kolomnya ada (aman terhadap perbedaan
-- skema lokal vs VPS). Idempotent: aman dijalankan ulang.

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

DO $$
DECLARE
  trgm_schema text;
  pair text[];
  idx_name text;
  targets text[][] := ARRAY[
    -- master
    ARRAY['barang', 'part_number'],
    ARRAY['barang', 'part_name'],
    ARRAY['customers', 'customer_name'],
    ARRAY['customers', 'customer_no'],
    ARRAY['vendors', 'vendor_name'],
    ARRAY['vendors', 'vendor_no'],
    -- header dokumen (kode & PIC)
    ARRAY['mrs', 'mr_kode'],
    ARRAY['mrs', 'mr_pic'],
    ARRAY['prs', 'pr_kode'],
    ARRAY['pos', 'po_kode'],
    ARRAY['pos', 'po_pic'],
    ARRAY['receives', 'ri_kode'],
    ARRAY['receives', 'ri_pic'],
    ARRAY['deliveries', 'dlv_kode'],
    ARRAY['deliveries', 'no_resi'],
    ARRAY['deliveries', 'pic'],
    ARRAY['item_transfers', 'it_kode'],
    ARRAY['item_transfers', 'pic'],
    ARRAY['job_costing', 'job_kode'],
    ARRAY['job_costing', 'finish_part'],
    ARRAY['job_costing', 'description'],
    ARRAY['so_reguler', 'so_kode'],
    ARRAY['so_reguler', 'so_pic'],
    ARRAY['so_reguler', 'customer_po_no'],
    ARRAY['so_reguler', 'marketing_name'],
    ARRAY['do_reguler', 'do_kode'],
    ARRAY['do_reguler', 'kode_po'],
    ARRAY['do_reguler', 'pic'],
    ARRAY['consignment_so', 'so_no'],
    ARRAY['consignment_so', 'no_po'],
    ARRAY['consignment_so', 'site'],
    ARRAY['spb', 'spb_no'],
    ARRAY['spb', 'spb_no_wo'],
    ARRAY['spb', 'spb_pic_gmi'],
    ARRAY['spb', 'spb_pic_ppa'],
    ARRAY['spb', 'spb_kode_unit'],
    ARRAY['spb', 'spb_tipe_unit'],
    ARRAY['spb', 'spb_brand'],
    ARRAY['spb_po', 'po_no'],
    ARRAY['spb_po', 'so_no'],
    ARRAY['spb_do', 'do_no'],
    ARRAY['spb_do', 'do_pic'],
    ARRAY['spb_invoice', 'invoice_no'],
    ARRAY['return_spb', 'rtn_kode'],
    -- item dokumen (filter "Barang" lewat embed barang_cocok!inner)
    ARRAY['mr_items', 'part_number'],
    ARRAY['mr_items', 'part_name'],
    ARRAY['pr_items', 'part_number'],
    ARRAY['pr_items', 'part_name'],
    ARRAY['po_items', 'part_number'],
    ARRAY['po_items', 'part_name'],
    ARRAY['receive_items', 'part_number'],
    ARRAY['receive_items', 'part_name'],
    ARRAY['delivery_items', 'part_number'],
    ARRAY['delivery_items', 'part_name'],
    ARRAY['item_transfer_items', 'part_number'],
    ARRAY['item_transfer_items', 'part_name'],
    ARRAY['job_costing_items', 'part_number'],
    ARRAY['job_costing_items', 'part_name'],
    ARRAY['job_costing_items', 'description'],
    ARRAY['so_reguler_items', 'part_number'],
    ARRAY['so_reguler_items', 'part_name'],
    ARRAY['do_reguler_items', 'part_number'],
    ARRAY['do_reguler_items', 'part_name'],
    ARRAY['consignment_so_items', 'part_number'],
    ARRAY['consignment_so_items', 'part_name'],
    ARRAY['spb_details', 'dtl_spb_part_number'],
    ARRAY['spb_details', 'dtl_spb_part_name']
  ];
BEGIN
  -- Di VPS pg_trgm bisa saja sudah terpasang di schema lain (mis. public):
  -- pakai schema tempat extension itu benar-benar berada.
  SELECT n.nspname INTO trgm_schema
  FROM pg_extension e
  JOIN pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname = 'pg_trgm';

  FOREACH pair SLICE 1 IN ARRAY targets LOOP
    IF EXISTS (
      SELECT 1
      FROM information_schema.columns c
      JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public'
        AND c.table_name = pair[1]
        AND c.column_name = pair[2]
        AND t.table_type = 'BASE TABLE'
        AND c.data_type IN ('text', 'character varying')
    ) THEN
      idx_name := left(format('idx_trgm_%s_%s', pair[1], pair[2]), 63);
      EXECUTE format(
        'CREATE INDEX IF NOT EXISTS %I ON public.%I USING gin (%I %I.gin_trgm_ops)',
        idx_name, pair[1], pair[2], trgm_schema
      );
    ELSE
      RAISE NOTICE 'Lewati trigram index %.% (tabel/kolom teks tidak ada)', pair[1], pair[2];
    END IF;
  END LOOP;
END
$$;
