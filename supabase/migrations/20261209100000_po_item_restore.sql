-- Migration: Pulihkan (restore) item PO yang sudah dibatalkan
-- Date: 2026-12-09
--
-- Item PO yang dibatalkan (qty_cancelled > 0) sekarang bisa dipulihkan oleh
-- approver PO / purchasing / moderator: qty_cancelled dikembalikan ke
-- po_items.qty sehingga barang itu bisa diterima lagi lewat RI. Kalau tidak
-- ada lagi item yang dibatalkan, PO kembali 'approved' (atau 'completed' bila
-- semua sudah diterima).
--
-- Perubahan DB:
-- 1. po_revisions.revision_kind menerima 'pulih_item' (Riwayat PO).
-- 2. po_item_status_logs.action 'restore' (kolom TEXT bebas, tanpa CHECK) --
--    tidak perlu DDL, hanya dicatat di komentar.
--
-- Backward-compat: hanya melonggarkan CHECK constraint; data lama tetap valid.

ALTER TABLE public.po_revisions DROP CONSTRAINT IF EXISTS po_revisions_revision_kind_check;
ALTER TABLE public.po_revisions ADD CONSTRAINT po_revisions_revision_kind_check
  CHECK (revision_kind IN ('revisi', 'edit_approver', 'batal_item', 'pulih_item'));

COMMENT ON COLUMN public.po_revisions.revision_kind IS
'revisi = purchasing/moderator (approval diulang); edit_approver = approver edit sebelum ada RI (approval tetap); batal_item = pembatalan item; pulih_item = item batal dipulihkan.';

COMMENT ON COLUMN public.po_item_status_logs.action IS
'status = status/estimasi/catatan diubah; cancel = item dibatalkan; restore = item batal dipulihkan.';
