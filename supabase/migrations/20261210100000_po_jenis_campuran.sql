-- Migration: PO campuran (item dari PR + Non-PR + SO Reguler dalam satu PO)
-- Date: 2026-12-10
--
-- Sejak revisi ini satu PO boleh berisi item dari beberapa sumber sekaligus.
-- Sumber kebenaran per item:
--   * po_items.pr_item_id terisi  -> item dari PR WMS
--   * po_items.so_item_id terisi  -> item dari SO Reguler
--   * keduanya kosong             -> item Non-PR (bebas dari master barang)
-- pos.po_jenis sekarang DITURUNKAN dari item: satu sumber -> 'reguler' /
-- 'so' / 'non_pr' (persis seperti sebelumnya, jadi semua alur lama tetap
-- sama), lebih dari satu sumber -> 'campuran'.
--
-- Aturan gudang penerima RI PO campuran berlaku per item: item SO -> gudang
-- penerima PO (pos.cabang_id), item Non-PR -> GMI-JAKARTA, item PR -> bebas.
--
-- Backward-compat: cuma pelonggaran CHECK. Code production lama tidak pernah
-- menulis 'campuran' dan tetap jalan apa adanya.

ALTER TABLE public.pos DROP CONSTRAINT IF EXISTS pos_po_jenis_check;
ALTER TABLE public.pos ADD CONSTRAINT pos_po_jenis_check
  CHECK (po_jenis IN ('reguler', 'non_pr', 'so', 'konsinyasi', 'campuran'));

COMMENT ON COLUMN public.pos.po_jenis IS
'Diturunkan dari item: reguler = semua item dari PR WMS; non_pr = semua item bebas dari master barang (PR hanya referensi teks po_pr_referensi + link opsional po_item_pr_links); so = semua item dari SO Reguler; konsinyasi = PO Rekonsil; campuran = item dari lebih dari satu sumber (lihat po_items.pr_item_id / so_item_id).';
