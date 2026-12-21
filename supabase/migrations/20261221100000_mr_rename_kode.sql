-- Edit No MR (moderator). Berlaku untuk MR biasa maupun Scheduled MR.
--
-- Dokumen lain (PR, PO, RI, Delivery, Item Transfer, WO, Job Costing, share
-- stock) membaca nomor MR lewat FK mr_id / mr_item_id, dan semua perhitungan
-- qty (alokasi, pemenuhan, sisa share stock) juga berbasis id, jadi tidak
-- terpengaruh. Yang menyimpan nomor MR sebagai TEKS dan disinkronkan di sini,
-- dalam satu transaksi dengan UPDATE mrs.mr_kode:
--   - stock_movements.reference_id        ('BYPASS-<mr_kode>', type 'SS')
--   - mr_sharestock_bypasses.reference_id ('BYPASS-<mr_kode>')
--   - notifications title/message/metadata
-- Qty, stok, status, dan approval tidak disentuh. Ringkasan lama di
-- moderator_edit_logs sengaja dibiarkan (catatan historis).
--
-- SECURITY DEFINER karena RLS notifications hanya mengizinkan user meng-update
-- notifikasinya sendiri. Akses dibatasi ke moderator.
-- Additive: hanya fungsi baru.

CREATE OR REPLACE FUNCTION public.rename_mr_kode(
  p_mr_id BIGINT,
  p_new_kode TEXT,
  p_reason TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_new TEXT := btrim(COALESCE(p_new_kode, ''));
  v_reason TEXT := btrim(COALESCE(p_reason, ''));
  v_old TEXT;
  v_pattern TEXT;
  v_repl TEXT;
  v_user_nama TEXT;
  v_stock_count INTEGER := 0;
  v_bypass_count INTEGER := 0;
  v_notif_count INTEGER := 0;
  v_notif_pr_count INTEGER := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Session expired.';
  END IF;
  IF NOT public.is_moderator() THEN
    RAISE EXCEPTION 'Hanya moderator yang dapat mengubah No MR.';
  END IF;
  IF v_new = '' THEN
    RAISE EXCEPTION 'No MR baru wajib diisi.';
  END IF;
  IF length(v_new) > 100 THEN
    RAISE EXCEPTION 'No MR maksimal 100 karakter.';
  END IF;
  IF v_reason = '' THEN
    RAISE EXCEPTION 'Alasan wajib diisi.';
  END IF;

  SELECT mr_kode INTO v_old
  FROM public.mrs
  WHERE id = p_mr_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MR tidak ditemukan.';
  END IF;

  IF v_old = v_new THEN
    RETURN jsonb_build_object('changed', false, 'old_kode', v_old, 'new_kode', v_new);
  END IF;

  -- Cek bentrok tanpa membedakan huruf besar/kecil supaya tidak lahir dua
  -- nomor yang tampak sama.
  IF EXISTS (
    SELECT 1 FROM public.mrs
    WHERE id <> p_mr_id AND lower(btrim(mr_kode)) = lower(v_new)
  ) THEN
    RAISE EXCEPTION 'No MR "%" sudah dipakai MR lain.', v_new;
  END IF;

  BEGIN
    UPDATE public.mrs
    SET mr_kode = v_new, updated_at = NOW()
    WHERE id = p_mr_id;
  EXCEPTION WHEN unique_violation THEN
    -- MR lain dengan nomor sama dibuat bersamaan.
    RAISE EXCEPTION 'No MR "%" sudah dipakai MR lain.', v_new;
  END;

  -- Referensi teks Bypass Share Stock (tautan riwayat stok -> MR).
  UPDATE public.stock_movements
  SET reference_id = 'BYPASS-' || v_new
  WHERE type = 'SS' AND reference_id = 'BYPASS-' || v_old;
  GET DIAGNOSTICS v_stock_count = ROW_COUNT;

  UPDATE public.mr_sharestock_bypasses b
  SET reference_id = 'BYPASS-' || v_new
  FROM public.mr_items mi
  WHERE mi.id = b.mr_item_id
    AND mi.mr_id = p_mr_id
    AND b.reference_id = 'BYPASS-' || v_old;
  GET DIAGNOSTICS v_bypass_count = ROW_COUNT;

  -- Notifikasi milik MR ini. Kode lama diganti hanya bila berdiri sendiri
  -- (tidak diapit huruf/angka), supaya "MR-1" tidak ikut mengubah "MR-10".
  v_pattern := '(^|[^A-Za-z0-9])'
    || regexp_replace(v_old, '([.^$*+?()\[\]{}|\\/-])', '\\\1', 'g')
    || '(?![A-Za-z0-9])';
  -- Di teks pengganti regexp_replace hanya "\" yang punya arti khusus ("&"
  -- polos itu literal; justru "\&" berarti teks yang cocok).
  v_repl := '\1' || replace(v_new, E'\\', E'\\\\');

  UPDATE public.notifications n
  SET
    title = regexp_replace(n.title, v_pattern, v_repl, 'g'),
    message = regexp_replace(n.message, v_pattern, v_repl, 'g'),
    metadata = CASE
      WHEN n.metadata->>'document_number' = v_old
        THEN n.metadata || jsonb_build_object('document_number', v_new)
      ELSE n.metadata
    END
  WHERE n.document_id = p_mr_id
    AND lower(n.document_type) IN ('mr', 'material request');
  GET DIAGNOSTICS v_notif_count = ROW_COUNT;

  -- Notifikasi "PR dibuat dari MR Anda" (dokumennya PR). Diganti hanya pada
  -- frasa MR-nya supaya No PR yang kebetulan memuat teks yang sama tetap utuh.
  UPDATE public.notifications n
  SET
    message = replace(n.message, 'berdasarkan MR ' || v_old || '.', 'berdasarkan MR ' || v_new || '.'),
    metadata = n.metadata || jsonb_build_object('source_mr', v_new)
  WHERE n.metadata->>'source_mr' = v_old;
  GET DIAGNOSTICS v_notif_pr_count = ROW_COUNT;

  SELECT nama INTO v_user_nama FROM public.profiles WHERE id = v_uid;

  INSERT INTO public.moderator_edit_logs (doc_type, doc_id, user_id, user_nama, summary, changes)
  VALUES (
    'mr',
    p_mr_id,
    v_uid,
    COALESCE(v_user_nama, '-'),
    format('Edit No MR: %s → %s. Alasan: %s', v_old, v_new, v_reason),
    jsonb_build_object(
      'action', 'rename_kode',
      'reason', v_reason,
      'before', jsonb_build_object('mr_kode', v_old),
      'after', jsonb_build_object('mr_kode', v_new),
      'stock_movements_synced', v_stock_count,
      'bypasses_synced', v_bypass_count,
      'notifications_synced', v_notif_count + v_notif_pr_count
    )
  );

  RETURN jsonb_build_object(
    'changed', true,
    'old_kode', v_old,
    'new_kode', v_new,
    'stock_movements_synced', v_stock_count,
    'bypasses_synced', v_bypass_count,
    'notifications_synced', v_notif_count + v_notif_pr_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rename_mr_kode(BIGINT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rename_mr_kode(BIGINT, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.rename_mr_kode(BIGINT, TEXT, TEXT) IS
'Edit No MR oleh moderator: update mrs.mr_kode, sinkron referensi BYPASS-<kode> (stock_movements, mr_sharestock_bypasses) dan teks notifications, lalu catat di moderator_edit_logs.';

-- Supaya PostgREST langsung mengenali fungsi baru.
NOTIFY pgrst, 'reload schema';
