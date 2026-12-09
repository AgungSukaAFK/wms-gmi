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
-- 1. po_revisions.revision_kind menerima 'pulih_item' (Riwayat PO) dan
--    'edit_moderator' (moderator edit isi PO lengkap tanpa approval ulang,
--    termasuk PO CLOSED; item yang dibatalkan terkunci).
-- 2. po_item_status_logs.action 'restore' (kolom TEXT bebas, tanpa CHECK) --
--    tidak perlu DDL, hanya dicatat di komentar.
-- 3. po_item_pr_links: policy UPDATE baru + DELETE diperluas untuk link item
--    PO yang sudah dibatalkan (lihat bagian 3).
--
-- Backward-compat: hanya melonggarkan CHECK constraint / RLS; data lama tetap valid.

ALTER TABLE public.po_revisions DROP CONSTRAINT IF EXISTS po_revisions_revision_kind_check;
ALTER TABLE public.po_revisions ADD CONSTRAINT po_revisions_revision_kind_check
  CHECK (revision_kind IN ('revisi', 'edit_approver', 'edit_moderator', 'batal_item', 'pulih_item'));

COMMENT ON COLUMN public.po_revisions.revision_kind IS
'revisi = purchasing/moderator (approval diulang); edit_approver = approver edit sebelum ada RI (approval tetap); edit_moderator = moderator edit isi PO tanpa approval ulang; batal_item = pembatalan item; pulih_item = item batal dipulihkan.';

COMMENT ON COLUMN public.po_item_status_logs.action IS
'status = status/estimasi/catatan diubah; cancel = item dibatalkan; restore = item batal dipulihkan.';

-- ---------------------------------------------------------------- 3
-- po_item_pr_links: batal item PO Non-PR memperkecil qty_pr link (UPDATE)
-- atau menghapusnya kalau batal penuh (DELETE). Sebelumnya tidak ada policy
-- UPDATE dan DELETE hanya moderator, sehingga pembatalan oleh approver /
-- purchasing diam-diam tidak mengubah link (qty PR tidak dibebaskan).
--
-- Aturan baru: moderator tetap boleh semuanya; user lain hanya boleh
-- UPDATE/DELETE link milik item PO yang SUDAH dibatalkan (qty_cancelled > 0).
-- Server action cancelPoItem menandai item batal lebih dulu, baru
-- menyesuaikan link. Hak membatalkan dicek di server action.
DROP POLICY IF EXISTS "po_item_pr_links_update" ON public.po_item_pr_links;
CREATE POLICY "po_item_pr_links_update"
  ON public.po_item_pr_links FOR UPDATE TO authenticated
  USING (
    public.is_moderator()
    OR EXISTS (
      SELECT 1 FROM public.po_items pi
      WHERE pi.id = po_item_pr_links.po_item_id AND pi.qty_cancelled > 0
    )
  )
  WITH CHECK (
    public.is_moderator()
    OR EXISTS (
      SELECT 1 FROM public.po_items pi
      WHERE pi.id = po_item_pr_links.po_item_id AND pi.qty_cancelled > 0
    )
  );

DROP POLICY IF EXISTS "po_item_pr_links_delete" ON public.po_item_pr_links;
CREATE POLICY "po_item_pr_links_delete"
  ON public.po_item_pr_links FOR DELETE TO authenticated
  USING (
    public.is_moderator()
    OR EXISTS (
      SELECT 1 FROM public.po_items pi
      WHERE pi.id = po_item_pr_links.po_item_id AND pi.qty_cancelled > 0
    )
  );
