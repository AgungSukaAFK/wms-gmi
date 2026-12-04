-- =====================================================================
-- SPB: sumber barang per item (Stok GMI / Konsinyasi) dalam 1 SPB
-- =====================================================================
-- Sebelumnya sumber barang ditentukan di header SPB (spb_is_consignment +
-- spb_vendor_id), jadi 1 SPB hanya bisa Stok GMI SAJA atau Konsinyasi SAJA.
-- Sekarang tiap baris spb_details membawa sumbernya sendiri:
--   dtl_spb_is_consignment = FALSE -> keluar dari stok GMI (stock)
--   dtl_spb_is_consignment = TRUE  -> keluar dari stok titipan vendor
--                                     dtl_spb_vendor_id (vendor_consignment_stock)
-- Header tetap dipakai sebagai ringkasan:
--   spb_is_consignment = ada minimal 1 item konsinyasi
--   spb_vendor_id      = vendor konsinyasi kalau cuma 1 vendor, selain itu NULL
-- =====================================================================

ALTER TABLE public.spb_details
  ADD COLUMN IF NOT EXISTS dtl_spb_is_consignment BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS dtl_spb_vendor_id BIGINT REFERENCES public.vendors(id);

ALTER TABLE public.spb_details DROP CONSTRAINT IF EXISTS spb_details_consignment_vendor_check;
ALTER TABLE public.spb_details ADD CONSTRAINT spb_details_consignment_vendor_check
  CHECK (NOT dtl_spb_is_consignment OR dtl_spb_vendor_id IS NOT NULL);

-- Backfill: SPB konsinyasi lama -> semua itemnya konsinyasi vendor header.
UPDATE public.spb_details d
SET dtl_spb_is_consignment = TRUE,
    dtl_spb_vendor_id = s.spb_vendor_id
FROM public.spb s
WHERE d.spb_id = s.id
  AND s.spb_is_consignment = TRUE
  AND s.spb_vendor_id IS NOT NULL
  AND d.dtl_spb_is_consignment = FALSE;

-- Header boleh konsinyasi tanpa vendor tunggal (SPB multi-vendor).
ALTER TABLE public.spb DROP CONSTRAINT IF EXISTS spb_consignment_vendor_check;

CREATE INDEX IF NOT EXISTS idx_spb_details_consignment_vendor
  ON public.spb_details(dtl_spb_vendor_id)
  WHERE dtl_spb_is_consignment;
