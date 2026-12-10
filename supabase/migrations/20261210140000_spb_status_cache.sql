-- Migration: Cache Base Status & Completing Status SPB (audit performa #10)
-- Date: 2026-12-10
--
-- Masalah:
--   spb_base_status / spb_base_missing / spb_completing_status adalah
--   computed column (fungsi per baris) yang menjalankan beberapa subquery
--   (spb_details, spb_po, spb_do, spb_invoice). Daftar SPB yang memfilter
--   atau mengurutkan berdasarkan status memaksa Postgres menghitung fungsi
--   ini untuk SELURUH SPB (plus count exact), bukan hanya 25 baris halaman.
--
-- Solusi:
--   - Hasilnya disimpan di kolom cache pada tabel spb:
--       spb_base_missing_cache, spb_base_status_cache, spb_completing_status_cache
--   - Dijaga trigger:
--       * spb (BEFORE INSERT/UPDATE)         -> hitung ulang baris itu sendiri
--       * spb_details / spb_po / spb_do / spb_invoice (AFTER, per statement,
--         transition table) -> hitung ulang SPB yang terdampak, sekali per
--         statement (insert batch import tetap murah).
--   - Fungsi computed column lama (nama & signature SAMA, jadi API/PostgREST
--     dan v_spb_report tidak berubah) kini hanya membaca kolom cache. Tanpa
--     SET search_path supaya bisa di-inline planner -> filter/sort status
--     memakai index.
--   - Logika lama dipindah ke *_compute(spb).
--
-- updated_at SPB tidak ikut berubah bila yang berubah hanya kolom cache.
-- Idempotent: aman dijalankan ulang.

-- 1. Kolom cache
ALTER TABLE public.spb
  ADD COLUMN IF NOT EXISTS spb_base_missing_cache TEXT[],
  ADD COLUMN IF NOT EXISTS spb_base_status_cache TEXT,
  ADD COLUMN IF NOT EXISTS spb_completing_status_cache TEXT;

-- 2. Logika hitung (salinan dari 20261111100000, tanpa perubahan)
CREATE OR REPLACE FUNCTION public.spb_base_missing_compute(s public.spb)
RETURNS TEXT[]
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN NULLIF(btrim(s.spb_no_wo), '')     IS NULL THEN 'No WO' END,
    CASE WHEN NULLIF(btrim(s.spb_section), '')   IS NULL THEN 'Section' END,
    CASE WHEN NULLIF(btrim(s.spb_pic_gmi), '')   IS NULL THEN 'PIC GMI' END,
    CASE WHEN NULLIF(btrim(s.spb_pic_ppa), '')   IS NULL THEN 'PIC PPA' END,
    CASE WHEN NULLIF(btrim(s.spb_kode_unit), '') IS NULL THEN 'Kode Unit' END,
    CASE WHEN NULLIF(btrim(s.spb_tipe_unit), '') IS NULL THEN 'Tipe Unit' END,
    CASE WHEN NOT EXISTS (
      SELECT 1 FROM public.spb_details sd WHERE sd.spb_id = s.id
    ) THEN 'Item' END
  ], NULL);
$$;

CREATE OR REPLACE FUNCTION public.spb_completing_status_compute(s public.spb)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT CASE
    WHEN s.spb_status = 'CANCELLED' THEN 'Cancelled'
    WHEN inv.n > 0 AND inv.unpaid = 0 THEN 'Paid'
    WHEN inv.n > 0 THEN 'Invoiced'
    WHEN EXISTS (
      SELECT 1
      FROM public.spb_do d
      JOIN public.spb_po p ON p.id = d.spb_po_id
      WHERE p.spb_id = s.id
    ) THEN 'Delivered'
    WHEN EXISTS (
      SELECT 1 FROM public.spb_po p WHERE p.spb_id = s.id
    ) THEN 'PO Customer'
    ELSE 'Quotation'
  END
  FROM (
    SELECT
      count(*) AS n,
      count(*) FILTER (WHERE i.payment_status IS DISTINCT FROM 'paid') AS unpaid
    FROM public.spb_invoice i
    JOIN public.spb_do d ON d.id = i.spb_do_id
    JOIN public.spb_po p ON p.id = d.spb_po_id
    WHERE p.spb_id = s.id
      AND i.approval_status IS DISTINCT FROM 'rejected'
  ) inv;
$$;

GRANT EXECUTE ON FUNCTION public.spb_base_missing_compute(public.spb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.spb_completing_status_compute(public.spb) TO authenticated;

-- 3. Trigger baris spb: hitung cache untuk baris yang ditulis.
--    Nama diawali "zz_" supaya jalan SETELAH update_spb_modtime (trigger
--    BEFORE dijalankan urut nama) dan bisa mengembalikan updated_at bila
--    yang berubah hanya kolom cache.
CREATE OR REPLACE FUNCTION public.spb_status_cache_row_trg()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ignore TEXT[] := ARRAY[
    'updated_at', 'spb_base_missing_cache',
    'spb_base_status_cache', 'spb_completing_status_cache'
  ];
BEGIN
  NEW.spb_base_missing_cache := public.spb_base_missing_compute(NEW);
  NEW.spb_base_status_cache := CASE
    WHEN cardinality(NEW.spb_base_missing_cache) = 0 THEN 'Lengkap'
    ELSE 'Belum Lengkap'
  END;
  NEW.spb_completing_status_cache := public.spb_completing_status_compute(NEW);

  IF TG_OP = 'UPDATE'
     AND (to_jsonb(NEW) - v_ignore) = (to_jsonb(OLD) - v_ignore) THEN
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS zz_spb_status_cache ON public.spb;
CREATE TRIGGER zz_spb_status_cache
  BEFORE INSERT OR UPDATE ON public.spb
  FOR EACH ROW EXECUTE FUNCTION public.spb_status_cache_row_trg();

-- 4. Refresh cache untuk sekumpulan SPB (hanya tulis bila berbeda).
CREATE OR REPLACE FUNCTION public.spb_refresh_status_cache(p_spb_ids BIGINT[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_spb_ids IS NULL OR cardinality(p_spb_ids) = 0 THEN
    RETURN;
  END IF;

  WITH calc AS (
    SELECT
      s.id,
      public.spb_base_missing_compute(s) AS missing,
      public.spb_completing_status_compute(s) AS completing
    FROM public.spb s
    WHERE s.id = ANY (p_spb_ids)
  )
  UPDATE public.spb s
  SET spb_base_missing_cache = c.missing
  FROM calc c
  WHERE s.id = c.id
    AND (s.spb_base_missing_cache IS DISTINCT FROM c.missing
         OR s.spb_completing_status_cache IS DISTINCT FROM c.completing);
  -- Trigger zz_spb_status_cache menghitung ulang ketiga kolom cache.
END;
$$;

REVOKE ALL ON FUNCTION public.spb_refresh_status_cache(BIGINT[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spb_refresh_status_cache(BIGINT[]) TO authenticated, service_role;

-- 5. Trigger tabel anak (per statement, transition table).
--    Transition table tidak boleh dipakai di trigger multi-event, jadi
--    satu fungsi per tabel dengan tiga trigger (INSERT/UPDATE/DELETE).

-- 5a. spb_details & spb_po: langsung punya spb_id
CREATE OR REPLACE FUNCTION public.spb_status_cache_by_spb_id_trg()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ids BIGINT[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT spb_id) INTO v_ids FROM new_rows;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT spb_id) INTO v_ids FROM old_rows;
  ELSE
    SELECT array_agg(DISTINCT x) INTO v_ids FROM (
      SELECT spb_id AS x FROM new_rows
      UNION SELECT spb_id FROM old_rows
    ) u;
  END IF;
  PERFORM public.spb_refresh_status_cache(v_ids);
  RETURN NULL;
END;
$$;

-- 5b. spb_do: lewat spb_po
CREATE OR REPLACE FUNCTION public.spb_status_cache_by_spb_do_trg()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_po_ids BIGINT[];
  v_ids BIGINT[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT spb_po_id) INTO v_po_ids FROM new_rows;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT spb_po_id) INTO v_po_ids FROM old_rows;
  ELSE
    SELECT array_agg(DISTINCT x) INTO v_po_ids FROM (
      SELECT spb_po_id AS x FROM new_rows
      UNION SELECT spb_po_id FROM old_rows
    ) u;
  END IF;
  SELECT array_agg(DISTINCT p.spb_id) INTO v_ids
  FROM public.spb_po p WHERE p.id = ANY (v_po_ids);
  PERFORM public.spb_refresh_status_cache(v_ids);
  RETURN NULL;
END;
$$;

-- 5c. spb_invoice: lewat spb_do -> spb_po
CREATE OR REPLACE FUNCTION public.spb_status_cache_by_spb_invoice_trg()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_do_ids BIGINT[];
  v_ids BIGINT[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT spb_do_id) INTO v_do_ids FROM new_rows;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT spb_do_id) INTO v_do_ids FROM old_rows;
  ELSE
    SELECT array_agg(DISTINCT x) INTO v_do_ids FROM (
      SELECT spb_do_id AS x FROM new_rows
      UNION SELECT spb_do_id FROM old_rows
    ) u;
  END IF;
  SELECT array_agg(DISTINCT p.spb_id) INTO v_ids
  FROM public.spb_do d
  JOIN public.spb_po p ON p.id = d.spb_po_id
  WHERE d.id = ANY (v_do_ids);
  PERFORM public.spb_refresh_status_cache(v_ids);
  RETURN NULL;
END;
$$;

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT * FROM (VALUES
      ('spb_details', 'spb_status_cache_by_spb_id_trg'),
      ('spb_po',      'spb_status_cache_by_spb_id_trg'),
      ('spb_do',      'spb_status_cache_by_spb_do_trg'),
      ('spb_invoice', 'spb_status_cache_by_spb_invoice_trg')
    ) AS x(tbl, fn)
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS spb_status_cache_ins ON public.%I', t.tbl);
    EXECUTE format('DROP TRIGGER IF EXISTS spb_status_cache_upd ON public.%I', t.tbl);
    EXECUTE format('DROP TRIGGER IF EXISTS spb_status_cache_del ON public.%I', t.tbl);
    EXECUTE format(
      'CREATE TRIGGER spb_status_cache_ins AFTER INSERT ON public.%I
         REFERENCING NEW TABLE AS new_rows
         FOR EACH STATEMENT EXECUTE FUNCTION public.%I()', t.tbl, t.fn);
    EXECUTE format(
      'CREATE TRIGGER spb_status_cache_upd AFTER UPDATE ON public.%I
         REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
         FOR EACH STATEMENT EXECUTE FUNCTION public.%I()', t.tbl, t.fn);
    EXECUTE format(
      'CREATE TRIGGER spb_status_cache_del AFTER DELETE ON public.%I
         REFERENCING OLD TABLE AS old_rows
         FOR EACH STATEMENT EXECUTE FUNCTION public.%I()', t.tbl, t.fn);
  END LOOP;
END $$;

-- 6. Backfill semua SPB yang ada (updated_at dipertahankan oleh trigger).
UPDATE public.spb s
SET spb_base_missing_cache = public.spb_base_missing_compute(s)
WHERE s.spb_base_missing_cache IS NULL
   OR s.spb_base_status_cache IS NULL
   OR s.spb_completing_status_cache IS NULL;

-- 7. Computed column publik -> baca cache (inline-able: tanpa SET, tanpa FROM).
CREATE OR REPLACE FUNCTION public.spb_base_missing(s public.spb)
RETURNS TEXT[]
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$ SELECT s.spb_base_missing_cache $$;

CREATE OR REPLACE FUNCTION public.spb_base_status(s public.spb)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$ SELECT s.spb_base_status_cache $$;

CREATE OR REPLACE FUNCTION public.spb_completing_status(s public.spb)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$ SELECT s.spb_completing_status_cache $$;

-- 8. Index untuk filter/sort status di daftar SPB
CREATE INDEX IF NOT EXISTS idx_spb_base_status_cache
  ON public.spb (spb_base_status_cache, id DESC) WHERE spb_is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_spb_completing_status_cache
  ON public.spb (spb_completing_status_cache, id DESC) WHERE spb_is_deleted = FALSE;

NOTIFY pgrst, 'reload schema';
