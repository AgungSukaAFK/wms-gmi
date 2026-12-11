-- Urutkan list RI berdasarkan gudang penerima.
--
-- Gudang penerima disimpan per item (receive_items.cabang_penerima_id) dan
-- satu RI bisa mendarat di beberapa gudang, jadi tidak ada kolom di receives
-- yang bisa dipakai ORDER BY. Fungsi ini menerima row receives sehingga
-- PostgREST memperlakukannya sebagai computed column (pola spb_base_status).
--
-- Hasil: nama gudang unik, urut abjad, dipisah ", " (mis. "GUDANG A, GUDANG B").
-- RI lama tanpa gudang per item memakai lokasi header (receives.cabang_id),
-- sama dengan yang ditampilkan di kolom "Lokasi Diterima".
--
-- Tidak mengubah tabel/data. Idempotent.

CREATE OR REPLACE FUNCTION public.ri_gudang_penerima(r public.receives)
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT COALESCE(
    (
      SELECT string_agg(DISTINCT c.nama_cabang::text, ', ' ORDER BY c.nama_cabang::text)
      FROM public.receive_items ri
      JOIN public.cabang c ON c.id = ri.cabang_penerima_id
      WHERE ri.ri_id = r.id
    ),
    (SELECT c.nama_cabang::text FROM public.cabang c WHERE c.id = r.cabang_id)
  );
$$;

GRANT EXECUTE ON FUNCTION public.ri_gudang_penerima(public.receives) TO authenticated, service_role;

COMMENT ON COLUMN public.receives.po_id IS
  'PO asal RI. RI baru selalu 1 PO (divalidasi di aplikasi). RI yang dibuat saat multi-PO sempat aktif (2026-12-11) bisa berisi PO lain: lihat receive_items.po_id.';

NOTIFY pgrst, 'reload schema';
