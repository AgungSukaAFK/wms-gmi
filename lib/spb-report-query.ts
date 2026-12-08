// Filter & sort Report SPB (view v_spb_report) yang dipakai bersama oleh
// server action getSpbReport (tabel di layar) dan export Excel di browser,
// supaya isi file export selalu sama dengan filter yang terlihat di layar.
//
// File ini sengaja BUKAN "use server": isinya fungsi sinkron yang menerima
// query builder supabase (server maupun browser).

import {
  isSpbBaseStatus,
  isSpbCompletingStatus,
  type SpbBaseStatus,
  type SpbCompletingStatus,
} from "@/lib/spb-status";
import { orIlikePattern } from "@/lib/supabase/search-filter";

export const SPB_REPORT_SORT_COLUMNS: Record<string, string> = {
  spb_tanggal: "spb_tanggal",
  spb_no: "spb_no",
  spb_status: "spb_status",
  spb_base_status: "spb_base_status",
  spb_completing_status: "spb_completing_status",
  po_no: "po_no",
  do_no: "do_no",
  invoice_no: "invoice_no",
};

// Whitelist kolom v_spb_report yang boleh difilter per kolom dari halaman
// Report SPB. Nama kolom dari client tidak pernah dipakai langsung tanpa
// lolos daftar ini.
export const SPB_REPORT_TEXT_FILTER_COLUMNS = [
  "spb_no",
  "dtl_spb_part_number",
  "dtl_spb_part_name",
  "dtl_spb_part_satuan",
  "spb_kode_unit",
  "spb_tipe_unit",
  "spb_brand",
  "spb_problem_remark",
  "spb_section",
  "spb_pic_gmi",
  "spb_pic_ppa",
  "spb_no_wo",
  "spb_status",
  "po_no",
  "so_no",
  "do_no",
  "invoice_no",
] as const;

export const SPB_REPORT_DATE_FILTER_COLUMNS = [
  "spb_tanggal",
  "spb_created_at",
  "po_created_at",
  "do_created_at",
  "invoice_date",
  "invoice_email_date",
] as const;

export const SPB_REPORT_NUMBER_FILTER_COLUMNS = ["dtl_spb_qty", "spb_hm"] as const;

export type SpbReportFilters = {
  text?: Partial<Record<(typeof SPB_REPORT_TEXT_FILTER_COLUMNS)[number], string>>;
  /** `from` inklusif, `to` eksklusif — keduanya ISO timestamp dari client. */
  dates?: Partial<
    Record<
      (typeof SPB_REPORT_DATE_FILTER_COLUMNS)[number],
      { from?: string; to?: string }
    >
  >;
  numbers?: Partial<
    Record<
      (typeof SPB_REPORT_NUMBER_FILTER_COLUMNS)[number],
      { min?: number; max?: number }
    >
  >;
  paymentStatus?: "all" | "paid" | "unpaid";
  baseStatus?: SpbBaseStatus;
  completingStatus?: SpbCompletingStatus;
};

export type SpbReportQueryParams = {
  search?: string;
  status?: "all" | "no_po" | "no_do" | "no_invoice";
  startDate?: string;
  endDate?: string;
  cabangIds?: number[];
  filters?: SpbReportFilters;
};

function escapeIlike(value: string) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Pasang semua filter Report SPB ke query builder PostgREST. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applySpbReportFilters<Q extends Record<string, any>>(
  query: Q,
  params?: SpbReportQueryParams,
): Q {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q: any = query;

  if (params?.search) {
    const p = orIlikePattern(params.search);
    q = q.or(
      `spb_no.ilike.${p},dtl_spb_part_number.ilike.${p},dtl_spb_part_name.ilike.${p},po_no.ilike.${p},do_no.ilike.${p},invoice_no.ilike.${p}`,
    );
  }

  if (params?.startDate) q = q.gte("spb_tanggal", params.startDate);
  if (params?.endDate) q = q.lte("spb_tanggal", params.endDate);

  if (params?.status === "no_po") {
    q = q.is("po_no", null);
  }
  if (params?.status === "no_do") {
    q = q.not("po_no", "is", null).is("do_no", null);
  }
  if (params?.status === "no_invoice") {
    q = q.not("do_no", "is", null).is("invoice_no", null);
  }

  // Kolom spb_cabang_id datang dari migration 20261001100000; filter ini cuma
  // dipasang kalau user memilih lokasi, jadi report tetap jalan sebelum
  // migration-nya dijalankan.
  if (params?.cabangIds?.length) {
    q = q.in("spb_cabang_id", params.cabangIds);
  }

  const filters = params?.filters;
  if (filters) {
    for (const column of SPB_REPORT_TEXT_FILTER_COLUMNS) {
      const value = filters.text?.[column]?.trim();
      if (value) q = q.ilike(column, `%${escapeIlike(value)}%`);
    }
    for (const column of SPB_REPORT_DATE_FILTER_COLUMNS) {
      const range = filters.dates?.[column];
      if (range?.from) q = q.gte(column, range.from);
      if (range?.to) q = q.lt(column, range.to);
    }
    for (const column of SPB_REPORT_NUMBER_FILTER_COLUMNS) {
      const range = filters.numbers?.[column];
      if (typeof range?.min === "number" && Number.isFinite(range.min)) {
        q = q.gte(column, range.min);
      }
      if (typeof range?.max === "number" && Number.isFinite(range.max)) {
        q = q.lte(column, range.max);
      }
    }
    // Status payment cuma bermakna untuk baris yang sudah punya invoice.
    if (filters.paymentStatus === "paid" || filters.paymentStatus === "unpaid") {
      q = q
        .not("invoice_no", "is", null)
        .eq("invoice_payment_status", filters.paymentStatus);
    }
    // Kolom status turunan dari migration 20261111100000; filter cuma
    // dipasang kalau dipilih user (report tetap jalan sebelum migration).
    if (isSpbBaseStatus(filters.baseStatus)) {
      q = q.eq("spb_base_status", filters.baseStatus);
    }
    if (isSpbCompletingStatus(filters.completingStatus)) {
      q = q.eq("spb_completing_status", filters.completingStatus);
    }
  }

  return q as Q;
}

/** Kolom sort ("spb_no_asc" → { column: "spb_no", ascending: true }). */
export function parseSpbReportSort(sort?: string) {
  const [key, dir] = (sort || "").split(/_(asc|desc)$/);
  const column = SPB_REPORT_SORT_COLUMNS[key];
  if (column) return { column, ascending: dir === "asc" };
  return { column: "spb_created_at", ascending: false };
}
