-- Index untuk kolom FK / filter / sort yang sering dipakai aplikasi tapi
-- belum punya index (audit performa #9).
--
-- Idempotent & aman dijalankan ulang:
--   * dilewati bila tabel/kolom tidak ada;
--   * dilewati bila SUDAH ada index (apa pun namanya) yang kolom
--     pertamanya sama dengan kolom pertama target — sehingga tidak
--     menduplikasi index yang mungkin sudah dibuat manual di VPS.
-- Btree created_at ASC juga dipakai Postgres untuk ORDER BY created_at DESC
-- (backward scan), jadi tidak perlu index DESC terpisah.

DO $$
DECLARE
  t record;
  v_first text;
  v_ok boolean;
  v_col text;
BEGIN
  FOR t IN
    SELECT * FROM (VALUES
      -- Lookup / FK
      ('delivery_items',     ARRAY['dlv_id']),
      ('receive_items',      ARRAY['po_item_id']),
      ('receive_items',      ARRAY['mr_id']),
      ('stock_movements',    ARRAY['reference_id', 'type']),
      ('return_spb_details', ARRAY['spb_dtl_id']),
      ('return_spb_details', ARRAY['rtn_id']),
      ('po_items',           ARRAY['pr_item_id']),
      ('po_items',           ARRAY['so_item_id']),
      ('po_items',           ARRAY['mr_id']),
      ('po_items',           ARRAY['part_id']),
      ('pr_items',           ARRAY['mr_item_id']),
      ('pr_items',           ARRAY['mr_id']),
      ('pr_items',           ARRAY['part_id']),
      ('mr_items',           ARRAY['part_id']),
      ('planning_supplies',  ARRAY['dlv_id']),
      ('planning_supplies',  ARRAY['mr_item_id']),
      ('deliveries',         ARRAY['mr_id']),
      ('do_reguler',         ARRAY['so_id']),
      -- Filter cabang
      ('mrs',                ARRAY['cabang_id']),
      ('prs',                ARRAY['cabang_id']),
      ('receives',           ARRAY['cabang_id']),
      ('deliveries',         ARRAY['dari_cabang_id']),
      ('deliveries',         ARRAY['ke_cabang_id']),
      ('job_costing',        ARRAY['cabang_id']),
      ('do_reguler',         ARRAY['cabang_id']),
      -- Filter status
      ('mrs',                ARRAY['mr_status']),
      ('prs',                ARRAY['pr_status']),
      ('pos',                ARRAY['po_status']),
      ('deliveries',         ARRAY['status']),
      ('so_reguler',         ARRAY['so_status']),
      ('do_reguler',         ARRAY['status']),
      ('working_orders',     ARRAY['wo_status']),
      -- Sort default list
      ('mrs',                ARRAY['created_at']),
      ('prs',                ARRAY['created_at']),
      ('pos',                ARRAY['created_at']),
      ('receives',           ARRAY['created_at']),
      ('receives',           ARRAY['ri_tanggal']),
      ('deliveries',         ARRAY['created_at']),
      ('item_transfers',     ARRAY['created_at']),
      ('so_reguler',         ARRAY['created_at']),
      ('do_reguler',         ARRAY['created_at']),
      ('job_costing',        ARRAY['created_at']),
      ('working_orders',     ARRAY['created_at']),
      ('stock_movements',    ARRAY['created_at'])
    ) AS x(tbl, cols)
  LOOP
    IF to_regclass('public.' || t.tbl) IS NULL THEN
      CONTINUE;
    END IF;

    v_ok := true;
    FOREACH v_col IN ARRAY t.cols LOOP
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = t.tbl AND column_name = v_col
      ) THEN
        v_ok := false;
      END IF;
    END LOOP;
    IF NOT v_ok THEN
      CONTINUE;
    END IF;

    v_first := t.cols[1];
    IF EXISTS (
      SELECT 1
      FROM pg_index i
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
      WHERE i.indrelid = ('public.' || t.tbl)::regclass
        AND a.attname = v_first
    ) THEN
      CONTINUE;
    END IF;

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON public.%I (%s)',
      'idx_' || t.tbl || '_' || array_to_string(t.cols, '_'),
      t.tbl,
      (SELECT string_agg(quote_ident(c), ', ') FROM unnest(t.cols) AS c)
    );
  END LOOP;
END $$;
