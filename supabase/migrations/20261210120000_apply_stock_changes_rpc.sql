-- RPC apply_stock_changes: terapkan sekumpulan mutasi stok + kartu stoknya
-- dalam SATU transaksi dan SATU roundtrip.
--
-- Sebelumnya aplikasi memutasi stok per part dari server Vercel (baca ->
-- update WHERE qty = qty_lama, diulang kalau bentrok), lalu insert kartu stok
-- satu per satu, dan kalau gagal di tengah jalan mengembalikan potongan yang
-- sudah terjadi secara manual. Dokumen 50 item = 150+ roundtrip ke VPS.
--
-- Di sini `UPDATE ... SET qty = qty + delta` sudah atomik (row lock), stok
-- negatif ditolak dengan RAISE EXCEPTION sehingga SEMUA perubahan (termasuk
-- kartu stok) ikut batal.
--
-- p_changes: array of
--   { "table": "stock" | "customer_stock" | "vendor_consignment_stock",
--     "part_id": int, "cabang_id": int, "customer_id": int, "vendor_id": int,
--     "delta": int, "allow_negative": bool, "label": text }
-- p_movements: array of
--   { "table": "stock_movements" | "vendor_consignment_movements",
--     "part_id", "cabang_id", "vendor_id", "qty_change", "type",
--     "reference_id", "notes", "created_by" }
-- Hasil: array { "before": int, "after": int } sesuai urutan p_changes.
--
-- SECURITY INVOKER: hak akses sama persis dengan update tabel stok langsung
-- dari aplikasi (RLS pemanggil tetap berlaku).

CREATE OR REPLACE FUNCTION public.apply_stock_changes(
  p_changes jsonb,
  p_movements jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  c record;
  v_table text;
  v_part bigint;
  v_cabang bigint;
  v_customer bigint;
  v_vendor bigint;
  v_delta integer;
  v_allow boolean;
  v_label text;
  v_before integer;
  v_after integer;
  v_results jsonb[] := ARRAY[]::jsonb[];
BEGIN
  IF p_changes IS NULL OR jsonb_typeof(p_changes) <> 'array' THEN
    RAISE EXCEPTION 'p_changes harus berupa array';
  END IF;

  v_results := array_fill(NULL::jsonb, ARRAY[jsonb_array_length(p_changes)]);

  -- Urutan proses dibuat tetap (tabel, part, lokasi) supaya dua transaksi
  -- yang menyentuh baris yang sama tidak saling deadlock. Perubahan dengan
  -- kunci sama tetap diproses sesuai urutan input.
  FOR c IN
    SELECT e.value AS ch, e.ord::int AS ord
    FROM jsonb_array_elements(p_changes) WITH ORDINALITY AS e(value, ord)
    ORDER BY
      coalesce(e.value->>'table', 'stock'),
      (e.value->>'part_id')::bigint,
      (e.value->>'vendor_id')::bigint NULLS FIRST,
      (e.value->>'customer_id')::bigint NULLS FIRST,
      (e.value->>'cabang_id')::bigint NULLS FIRST,
      e.ord
  LOOP
    v_table    := coalesce(c.ch->>'table', 'stock');
    v_part     := (c.ch->>'part_id')::bigint;
    v_cabang   := (c.ch->>'cabang_id')::bigint;
    v_customer := (c.ch->>'customer_id')::bigint;
    v_vendor   := (c.ch->>'vendor_id')::bigint;
    v_delta    := coalesce((c.ch->>'delta')::integer, 0);
    v_allow    := coalesce((c.ch->>'allow_negative')::boolean, false);
    v_label    := coalesce(nullif(c.ch->>'label', ''), 'part ' || v_part);
    v_before   := NULL;

    IF v_part IS NULL THEN
      RAISE EXCEPTION 'part_id wajib diisi';
    END IF;

    IF v_table = 'stock' THEN
      IF v_cabang IS NULL THEN RAISE EXCEPTION 'cabang_id wajib diisi (stock)'; END IF;
      IF v_delta = 0 THEN
        SELECT qty INTO v_before FROM stock WHERE part_id = v_part AND cabang_id = v_cabang;
        v_before := coalesce(v_before, 0);
        v_after := v_before;
      ELSE
        UPDATE stock SET qty = qty + v_delta, updated_at = now()
        WHERE part_id = v_part AND cabang_id = v_cabang
        RETURNING qty - v_delta, qty INTO v_before, v_after;
        IF NOT FOUND THEN
          IF v_delta < 0 AND NOT v_allow THEN
            RAISE EXCEPTION 'Stok % tidak ditemukan / tidak mencukupi (butuh %).', v_label, -v_delta;
          END IF;
          INSERT INTO stock (part_id, cabang_id, qty) VALUES (v_part, v_cabang, v_delta)
          ON CONFLICT (part_id, cabang_id)
          DO UPDATE SET qty = stock.qty + EXCLUDED.qty, updated_at = now()
          RETURNING qty - v_delta, qty INTO v_before, v_after;
        END IF;
      END IF;

    ELSIF v_table = 'customer_stock' THEN
      IF v_customer IS NULL THEN RAISE EXCEPTION 'customer_id wajib diisi (customer_stock)'; END IF;
      IF v_delta = 0 THEN
        SELECT qty INTO v_before FROM customer_stock WHERE part_id = v_part AND customer_id = v_customer;
        v_before := coalesce(v_before, 0);
        v_after := v_before;
      ELSE
        UPDATE customer_stock SET qty = qty + v_delta
        WHERE part_id = v_part AND customer_id = v_customer
        RETURNING qty - v_delta, qty INTO v_before, v_after;
        IF NOT FOUND THEN
          IF v_delta < 0 AND NOT v_allow THEN
            RAISE EXCEPTION 'Stok % tidak ditemukan / tidak mencukupi (butuh %).', v_label, -v_delta;
          END IF;
          INSERT INTO customer_stock (part_id, customer_id, qty) VALUES (v_part, v_customer, v_delta)
          ON CONFLICT (customer_id, part_id)
          DO UPDATE SET qty = customer_stock.qty + EXCLUDED.qty
          RETURNING qty - v_delta, qty INTO v_before, v_after;
        END IF;
      END IF;

    ELSIF v_table = 'vendor_consignment_stock' THEN
      IF v_vendor IS NULL OR v_cabang IS NULL THEN
        RAISE EXCEPTION 'vendor_id & cabang_id wajib diisi (vendor_consignment_stock)';
      END IF;
      IF v_delta = 0 THEN
        SELECT qty INTO v_before FROM vendor_consignment_stock
        WHERE part_id = v_part AND vendor_id = v_vendor AND cabang_id = v_cabang;
        v_before := coalesce(v_before, 0);
        v_after := v_before;
      ELSE
        UPDATE vendor_consignment_stock SET qty = qty + v_delta
        WHERE part_id = v_part AND vendor_id = v_vendor AND cabang_id = v_cabang
        RETURNING qty - v_delta, qty INTO v_before, v_after;
        IF NOT FOUND THEN
          IF v_delta < 0 AND NOT v_allow THEN
            RAISE EXCEPTION 'Stok % tidak ditemukan / tidak mencukupi (butuh %).', v_label, -v_delta;
          END IF;
          INSERT INTO vendor_consignment_stock (vendor_id, cabang_id, part_id, qty)
          VALUES (v_vendor, v_cabang, v_part, v_delta)
          ON CONFLICT (vendor_id, cabang_id, part_id)
          DO UPDATE SET qty = vendor_consignment_stock.qty + EXCLUDED.qty
          RETURNING qty - v_delta, qty INTO v_before, v_after;
        END IF;
      END IF;

    ELSE
      RAISE EXCEPTION 'Tabel stok tidak dikenal: %', v_table;
    END IF;

    IF v_after < 0 AND NOT v_allow AND v_delta < 0 THEN
      RAISE EXCEPTION 'Stok % tidak mencukupi (tersedia %, butuh %).', v_label, v_before, -v_delta;
    END IF;

    v_results[c.ord] := jsonb_build_object('before', v_before, 'after', v_after);
  END LOOP;

  IF p_movements IS NOT NULL AND jsonb_typeof(p_movements) = 'array' THEN
    INSERT INTO stock_movements (part_id, cabang_id, qty_change, type, reference_id, notes, created_by)
    SELECT m.part_id, m.cabang_id, m.qty_change, m.type, m.reference_id, m.notes, m.created_by
    FROM jsonb_array_elements(p_movements) AS e(value),
         jsonb_to_record(e.value) AS m(
           part_id bigint, cabang_id bigint, qty_change integer, type text,
           reference_id text, notes text, created_by uuid
         )
    WHERE coalesce(e.value->>'table', 'stock_movements') = 'stock_movements';

    INSERT INTO vendor_consignment_movements
      (vendor_id, cabang_id, part_id, qty_change, type, reference_id, notes, created_by)
    SELECT m.vendor_id, m.cabang_id, m.part_id, m.qty_change, m.type, m.reference_id, m.notes, m.created_by
    FROM jsonb_array_elements(p_movements) AS e(value),
         jsonb_to_record(e.value) AS m(
           vendor_id bigint, cabang_id bigint, part_id bigint, qty_change integer,
           type text, reference_id text, notes text, created_by uuid
         )
    WHERE e.value->>'table' = 'vendor_consignment_movements';
  END IF;

  RETURN to_jsonb(v_results);
END
$$;

REVOKE ALL ON FUNCTION public.apply_stock_changes(jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_stock_changes(jsonb, jsonb) TO authenticated, service_role;
