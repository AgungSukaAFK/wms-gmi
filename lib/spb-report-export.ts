// Pengambilan data Report SPB untuk export Excel, langsung dari browser ke
// Supabase (tidak lewat server action, jadi tidak kena batas waktu request
// Vercel).
//
// Kenapa tidak pakai page/offset seperti tabel di layar: v_spb_report
// menghitung status turunan per baris, dan OFFSET n tetap memproses n baris
// sebelumnya. Export ribuan baris jadi makin lambat tiap halaman lalu
// timeout. Di sini dipakai keyset per spb_id (spb_id <= cursor, urut turun),
// jadi tiap potongan cuma memproses barisnya sendiri. Count hanya sekali
// di awal, untuk progress.

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  applySpbReportFilters,
  parseSpbReportSort,
  type SpbReportQueryParams,
} from "@/lib/spb-report-query";

/** Kolom yang dipakai file export (bukan select *). */
export const SPB_REPORT_EXPORT_COLUMNS = [
  "spb_id",
  "spb_dtl_id",
  "spb_tanggal",
  "spb_no",
  "spb_gudang",
  "dtl_spb_part_number",
  "dtl_spb_part_name",
  "dtl_spb_qty",
  "dtl_spb_part_satuan",
  "spb_kode_unit",
  "spb_tipe_unit",
  "spb_brand",
  "spb_hm",
  "spb_problem_remark",
  "spb_section",
  "spb_pic_gmi",
  "spb_pic_ppa",
  "spb_no_wo",
  "spb_created_at",
  "spb_status",
  "spb_base_status",
  "spb_base_missing",
  "spb_completing_status",
  "po_no",
  "so_no",
  "po_created_at",
  "do_no",
  "do_created_at",
  "invoice_no",
  "invoice_date",
  "invoice_email_date",
  "invoice_payment_status",
].join(",");

// Satu potongan = 1000 baris (batas max-rows default PostgREST Supabase).
const CHUNK_SIZE = 1000;

export type ExportProgress = {
  phase: "counting" | "fetching";
  loaded: number;
  total: number;
};

type Row = Record<string, unknown> & { spb_id: number | string };

export class ExportCancelledError extends Error {
  constructor() {
    super("Export dibatalkan.");
    this.name = "ExportCancelledError";
  }
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new ExportCancelledError();
}

/**
 * Ambil semua baris Report SPB sesuai filter, urut sesuai `sort` yang
 * dipilih di layar (tiebreaker sama: spb_id turun, spb_dtl_id naik).
 */
export async function fetchSpbReportForExport(
  supabase: SupabaseClient,
  params: SpbReportQueryParams & { sort?: string },
  opts: {
    onProgress?: (p: ExportProgress) => void;
    signal?: AbortSignal;
  } = {},
): Promise<Row[]> {
  const { onProgress, signal } = opts;

  onProgress?.({ phase: "counting", loaded: 0, total: 0 });
  const countQuery = applySpbReportFilters(
    supabase.from("v_spb_report").select("spb_id", { count: "exact", head: true }),
    params,
  );
  const { count, error: countError } = await (signal
    ? countQuery.abortSignal(signal)
    : countQuery);
  throwIfAborted(signal);
  if (countError) throw new Error(countError.message);
  const total = count || 0;
  if (!total) return [];

  const rows: Row[] = [];
  const report = () =>
    onProgress?.({ phase: "fetching", loaded: rows.length, total });
  report();

  const fetchChunk = async (cursor: number | null, exactSpbId?: number, offset = 0) => {
    let q = supabase.from("v_spb_report").select(SPB_REPORT_EXPORT_COLUMNS);
    q = applySpbReportFilters(q, params);
    if (exactSpbId !== undefined) q = q.eq("spb_id", exactSpbId);
    else if (cursor !== null) q = q.lte("spb_id", cursor);
    q = q
      .order("spb_id", { ascending: false })
      .order("spb_dtl_id", { ascending: true })
      .range(offset, offset + CHUNK_SIZE - 1);
    if (signal) q = q.abortSignal(signal);
    const { data, error } = await q;
    throwIfAborted(signal);
    if (error) throw new Error(error.message);
    return (data || []) as unknown as Row[];
  };

  let cursor: number | null = null;
  // Batas aman supaya loop tidak pernah jalan tanpa akhir.
  for (let guard = 0; guard < 100_000; guard += 1) {
    const chunk = await fetchChunk(cursor);
    if (chunk.length === 0) break;

    const firstId = Number(chunk[0].spb_id);
    const lastId = Number(chunk[chunk.length - 1].spb_id);

    // Potongan pendek = sisa data habis. Dicek juga terhadap total supaya
    // tetap benar kalau max-rows server ternyata < CHUNK_SIZE.
    if (chunk.length < CHUNK_SIZE && rows.length + chunk.length >= total) {
      rows.push(...chunk);
      break;
    }

    if (firstId === lastId) {
      // Satu SPB memenuhi satu potongan penuh: ambil SPB itu sampai habis.
      const pageSize = chunk.length;
      rows.push(...chunk);
      for (let offset = pageSize; ; offset += pageSize) {
        const more = await fetchChunk(null, lastId, offset);
        rows.push(...more);
        report();
        if (more.length < pageSize) break;
      }
      cursor = lastId - 1;
    } else {
      // Baris SPB terakhir bisa terpotong batas potongan: simpan SPB yang
      // pasti lengkap, SPB terakhir diambil utuh di potongan berikutnya.
      for (const row of chunk) {
        if (Number(row.spb_id) !== lastId) rows.push(row);
      }
      cursor = lastId;
    }
    report();
  }
  report();

  return sortLikeScreen(rows, params.sort);
}

/**
 * Urutkan sesuai kolom sort di layar. Data masuk sudah urut tiebreaker
 * (spb_id turun, spb_dtl_id naik) dan Array.sort stabil, jadi urutan baris
 * kembar sama dengan tabel. Null mengikuti Postgres: terakhir saat naik,
 * pertama saat turun.
 */
function sortLikeScreen(rows: Row[], sort?: string) {
  const { column, ascending } = parseSpbReportSort(sort);
  const dir = ascending ? 1 : -1;
  return rows.sort((a, b) => {
    const av = a[column];
    const bv = b[column];
    const aNull = av === null || av === undefined;
    const bNull = bv === null || bv === undefined;
    if (aNull || bNull) {
      if (aNull && bNull) return 0;
      return (aNull ? 1 : -1) * dir;
    }
    if (typeof av === "number" && typeof bv === "number") {
      return (av - bv) * dir;
    }
    const as = String(av);
    const bs = String(bv);
    return (as < bs ? -1 : as > bs ? 1 : 0) * dir;
  });
}
