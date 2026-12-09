-- Edit No PR (moderator).
--
-- pr_kode adalah TEXT bebas (diisi manual saat create PR) dan dokumen lain
-- (pr_items, po_items, RPC pending approval, dst.) membacanya lewat FK pr_id,
-- jadi cukup UPDATE prs.pr_kode. Yang perlu disinkronkan manual hanya snapshot
-- teks di notifications (title/message/metadata) -- sama seperti perbaikan
-- manual di 20260922100000_fix_pr_kode_gmi_3663_typo.sql.
--
-- Dibuat SECURITY DEFINER karena RLS notifications hanya mengizinkan user
-- meng-update notifikasinya sendiri. Akses dibatasi ke moderator.

CREATE OR REPLACE FUNCTION public.rename_pr_kode(
  p_pr_id BIGINT,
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
  v_notif_count INTEGER := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Session expired.';
  END IF;
  IF NOT public.is_moderator() THEN
    RAISE EXCEPTION 'Hanya moderator yang dapat mengubah No PR.';
  END IF;
  IF v_new = '' THEN
    RAISE EXCEPTION 'No PR baru wajib diisi.';
  END IF;
  IF length(v_new) > 100 THEN
    RAISE EXCEPTION 'No PR maksimal 100 karakter.';
  END IF;
  IF v_reason = '' THEN
    RAISE EXCEPTION 'Alasan wajib diisi.';
  END IF;

  SELECT pr_kode INTO v_old
  FROM public.prs
  WHERE id = p_pr_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PR tidak ditemukan.';
  END IF;

  IF v_old = v_new THEN
    RETURN jsonb_build_object('changed', false, 'old_kode', v_old, 'new_kode', v_new);
  END IF;

  -- Cek bentrok tanpa membedakan huruf besar/kecil supaya tidak lahir dua
  -- nomor yang tampak sama (mis. PR-GMI-1 vs pr-gmi-1).
  IF EXISTS (
    SELECT 1 FROM public.prs
    WHERE id <> p_pr_id AND lower(pr_kode) = lower(v_new)
  ) THEN
    RAISE EXCEPTION 'No PR "%" sudah dipakai PR lain.', v_new;
  END IF;

  UPDATE public.prs
  SET pr_kode = v_new, updated_at = NOW()
  WHERE id = p_pr_id;

  -- Ganti kode lama hanya bila berdiri sendiri (tidak diapit huruf/angka),
  -- supaya mengganti "PR-1" tidak ikut mengubah "PR-10".
  v_pattern := '(^|[^A-Za-z0-9])'
    || regexp_replace(v_old, '([.^$*+?()\[\]{}|\\/-])', '\\\1', 'g')
    || '(?![A-Za-z0-9])';
  -- Di teks pengganti regexp_replace, "\" dan "&" punya arti khusus.
  v_repl := '\1' || replace(replace(v_new, E'\\', E'\\\\'), '&', E'\\&');

  UPDATE public.notifications n
  SET
    title = regexp_replace(n.title, v_pattern, v_repl, 'g'),
    message = CASE
      WHEN n.message IS NULL THEN NULL
      ELSE regexp_replace(n.message, v_pattern, v_repl, 'g')
    END,
    metadata = CASE
      WHEN n.metadata IS NULL THEN NULL
      ELSE n.metadata
        || CASE WHEN n.metadata->>'document_number' = v_old
             THEN jsonb_build_object('document_number', v_new) ELSE '{}'::jsonb END
        || CASE WHEN n.metadata->>'source_pr' = v_old
             THEN jsonb_build_object('source_pr', v_new) ELSE '{}'::jsonb END
    END
  WHERE (lower(n.document_type) IN ('pr', 'purchase request') AND n.document_id = p_pr_id)
     OR n.metadata->>'source_pr' = v_old
     OR (n.metadata->>'document_number' = v_old
         AND lower(COALESCE(n.document_type, '')) IN ('pr', 'purchase request'));
  GET DIAGNOSTICS v_notif_count = ROW_COUNT;

  SELECT nama INTO v_user_nama FROM public.profiles WHERE id = v_uid;

  INSERT INTO public.moderator_edit_logs (doc_type, doc_id, user_id, user_nama, summary, changes)
  VALUES (
    'pr',
    p_pr_id,
    v_uid,
    COALESCE(v_user_nama, '-'),
    format('Edit No PR: %s → %s. Alasan: %s', v_old, v_new, v_reason),
    jsonb_build_object(
      'action', 'rename_kode',
      'reason', v_reason,
      'before', jsonb_build_object('pr_kode', v_old),
      'after', jsonb_build_object('pr_kode', v_new),
      'notifications_synced', v_notif_count
    )
  );

  RETURN jsonb_build_object(
    'changed', true,
    'old_kode', v_old,
    'new_kode', v_new,
    'notifications_synced', v_notif_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rename_pr_kode(BIGINT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rename_pr_kode(BIGINT, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.rename_pr_kode(BIGINT, TEXT, TEXT) IS
'Edit No PR oleh moderator: update prs.pr_kode, sinkron snapshot teks di notifications, dan catat di moderator_edit_logs.';
