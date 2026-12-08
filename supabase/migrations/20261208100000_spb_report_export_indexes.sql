-- Migration: Index join v_spb_report (percepat Report SPB & export Excel)
-- Date: 2026-12-08
-- Description:
--   v_spb_report join dari detail SPB ke anak-anaknya:
--     spb_details -> spb_po_details.spb_dtl_id      (index sudah ada, 20261109100000)
--     spb_po_details -> spb_do_details.spb_po_dtl_id   (BELUM ada index)
--     spb_do_details -> spb_invoice_details.spb_do_dtl_id (BELUM ada index)
--   Tanpa dua index terakhir, setiap query report (termasuk tiap potongan
--   export) harus scan penuh spb_do_details & spb_invoice_details.
--
--   Export Excel Report SPB sekarang mengambil data per potongan
--   berdasarkan spb_id (keyset, bukan OFFSET), jadi join per SPB lewat index
--   ini yang menentukan kecepatannya.
--
--   Hanya menambah index. Tidak ada perubahan tabel/view/data.
--   Idempotent: aman dijalankan ulang.

CREATE INDEX IF NOT EXISTS idx_spb_do_details_spb_po_dtl_id
  ON public.spb_do_details (spb_po_dtl_id);

CREATE INDEX IF NOT EXISTS idx_spb_invoice_details_spb_do_dtl_id
  ON public.spb_invoice_details (spb_do_dtl_id);

-- Sort default Report SPB (DATE INPUT SPB terbaru) & sort TGL SPB.
CREATE INDEX IF NOT EXISTS idx_spb_created_at
  ON public.spb (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_spb_tanggal
  ON public.spb (spb_tanggal DESC);

ANALYZE public.spb;
ANALYZE public.spb_details;
ANALYZE public.spb_po_details;
ANALYZE public.spb_do_details;
ANALYZE public.spb_invoice_details;
