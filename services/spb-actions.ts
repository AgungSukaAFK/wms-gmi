"use server";

import { createClient } from "@/lib/supabase/server";
import {
  isSpbBaseStatus,
  isSpbCompletingStatus,
  type SpbBaseStatus,
  type SpbCompletingStatus,
} from "@/lib/spb-status";
import { revalidatePath } from "next/cache";
import {
  postReturnSpb,
  postSpbStockOut,
  refreshSpbStatus,
  resolveSpbIdFromInvoice,
  returnSpbOutstandingStock,
} from "@/lib/spb-posting";
import { findSpbRekonsil } from "@/lib/vendor-consignment";
import { orIlikePattern } from "@/lib/supabase/search-filter";

type SpbItemPayload = {
  part_id: number;
  dtl_spb_part_number: string;
  dtl_spb_part_name: string;
  dtl_spb_part_satuan: string;
  dtl_spb_qty: number;
  // Sumber barang per item: false = Stok GMI, true = stok titipan vendor
  // (konsinyasi) dtl_spb_vendor_id di gudang SPB -- lihat lib/spb-posting.ts.
  // 1 SPB boleh campur item Stok GMI & Konsinyasi.
  dtl_spb_is_consignment?: boolean;
  dtl_spb_vendor_id?: number | null;
};

type CreateSpbPayload = {
  spb_no: string;
  approval_template_id: number;
  spb_tanggal: string;
  spb_no_wo?: string;
  spb_section?: string;
  spb_pic_gmi?: string;
  spb_pic_ppa?: string;
  spb_kode_unit?: string;
  spb_tipe_unit?: string;
  spb_brand?: string;
  spb_hm?: number;
  spb_problem_remark?: string;
  spb_gudang?: string;
  cabang_id?: number;
  items: SpbItemPayload[];
};

function toISODate(date: Date) {
  return date.toISOString();
}

function formatNumber3(n: number) {
  return String(n).padStart(3, "0");
}

function revalidateStockOutPaths() {
  revalidatePath("/spb");
  revalidatePath("/spb/report");
  revalidatePath("/spb/po");
  revalidatePath("/spb/do");
  revalidatePath("/spb/invoice");
  revalidatePath("/return-spb");
}

async function getCurrentUserProfile() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { user: null, profile: null, error: "Tidak terautentikasi." };
  }

  const { data: profile, error } = await supabase
    .from("profiles")
    .select("id, nama, email, cabang_id, cabang:cabang_id(nama_cabang)")
    .eq("id", user.id)
    .maybeSingle();

  if (error) {
    return { user, profile: null, error: error.message };
  }

  return { user, profile: profile || null, error: null as string | null };
}

async function getRoleNames(supabase: any, userId: string): Promise<string[]> {
  const { data: roleRows } = await supabase
    .from("user_roles")
    .select("roles(name)")
    .eq("user_id", userId);

  return (roleRows || [])
    .map((row: any) => row?.roles?.name)
    .filter((name: string | undefined): name is string => Boolean(name));
}

async function requireModeratorOrAdmin() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Tidak terautentikasi." } as const;

  const roleNames = await getRoleNames(supabase, user.id);
  const allowed = roleNames.some(
    (role) => role === "moderator" || role === "admin",
  );
  if (!allowed) {
    return {
      error:
        "Akses ditolak. Hanya moderator/admin yang dapat mengubah atau menghapus SPB.",
    } as const;
  }

  return { supabase, user } as const;
}

// SPB tidak lagi punya approval digital; approval_template cuma dipakai untuk
// menentukan siapa yang ditaruh di slot tanda tangan cetak (1 Yang Menyerahkan +
// maks 3 Mengetahui = 4 slot total, mengikuti form fisik SPB).
const MAX_SIGNATURE_SLOTS = 4;

const STOCK_OUT_APPROVAL_TYPES = {
  spb: "Stock Out - SPB",
  spb_po: "Stock Out - SPB PO",
  spb_do: "Stock Out - SPB DO",
  spb_invoice: "Stock Out - SPB Invoice",
  return_spb: "Return SPB",
} as const;

type StockOutDocType = keyof typeof STOCK_OUT_APPROVAL_TYPES;

async function buildStockOutApprovalFlow(
  supabase: any,
  docType: StockOutDocType,
  cabangId: number,
  requesterId: string,
  templateId: number,
) {
  const approvalType = STOCK_OUT_APPROVAL_TYPES[docType];

  const { data: template } = await supabase
    .from("approval_templates")
    .select("id, cabang_id")
    .eq("id", templateId)
    .eq("type", approvalType)
    .or(`cabang_id.eq.${cabangId},cabang_id.is.null`)
    .maybeSingle();

  if (!template) return [];

  const { data: steps } = await supabase
    .from("approval_template_steps")
    .select("*, profiles(*)")
    .eq("template_id", template.id)
    .order("step_order");

  if (!steps?.length) return [];

  const { data: requesterProfile } = await supabase
    .from("profiles")
    .select("id, nama, email")
    .eq("id", requesterId)
    .maybeSingle();

  return steps.map((step: any) => {
    const isRequester = step.approver_type === "requester";
    const profile = isRequester ? requesterProfile : step.profiles;
    return {
      // Step "user" tanpa user_id (TTD eksternal) sengaja dibiarkan tanpa nama --
      // di cetak cuma jabatannya (position) yang tampil.
      type: isRequester ? "Requester" : profile?.nama || "Approver",
      status: "pending",
      userid: profile?.id || "",
      nama: profile?.nama || "",
      email: profile?.email || "",
      level: step.step_order,
      // "menyetujui" | "mengetahui" — preserved from template step, dipakai
      // Moderator Edit (lihat services/moderator-edit-actions.ts). Sebelumnya
      // field ini tidak diisi (beda dengan _buildApprovalFlow di
      // procurement-actions.ts), jadi hilang begitu approval dokumen ini
      // dimuat ulang lewat mode edit — selalu jatuh ke default "menyetujui".
      approval_role: isRequester ? "menyetujui" : (step.level ?? "menyetujui"),
      position: step.position_label || null,
      processed_at: null,
      notes: null,
      snapshot: null,
    };
  });
}

// Cabang sebuah dokumen SPB (atau turunannya) ditentukan lewat SPB sumbernya
// (rantai spb -> spb_po -> spb_do -> spb_invoice, atau langsung cabang_id
// untuk spb/return_spb), dipakai untuk mencocokkan template approval yang
// scope ke cabang tsb (atau template Global).
async function resolveStockOutCabangId(
  supabase: any,
  docType: StockOutDocType,
  docId: number,
): Promise<number | null> {
  if (docType === "spb") {
    const { data } = await supabase.from("spb").select("cabang_id").eq("id", docId).single();
    return (data as any)?.cabang_id ?? null;
  }
  if (docType === "spb_po") {
    const { data } = await supabase
      .from("spb_po")
      .select("spb:spb_id(cabang_id)")
      .eq("id", docId)
      .single();
    const spbRelation = Array.isArray((data as any)?.spb)
      ? (data as any)?.spb?.[0]
      : (data as any)?.spb;
    return spbRelation?.cabang_id ?? null;
  }
  if (docType === "spb_do") {
    const { data } = await supabase
      .from("spb_do")
      .select("po:spb_po_id(spb:spb_id(cabang_id))")
      .eq("id", docId)
      .single();
    const poRelation = Array.isArray((data as any)?.po)
      ? (data as any)?.po?.[0]
      : (data as any)?.po;
    const spbRelation = Array.isArray(poRelation?.spb) ? poRelation?.spb?.[0] : poRelation?.spb;
    return spbRelation?.cabang_id ?? null;
  }
  if (docType === "spb_invoice") {
    const { data } = await supabase
      .from("spb_invoice")
      .select("do:spb_do_id(po:spb_po_id(spb:spb_id(cabang_id)))")
      .eq("id", docId)
      .single();
    const doRelation = Array.isArray((data as any)?.do)
      ? (data as any)?.do?.[0]
      : (data as any)?.do;
    const poRelation = Array.isArray(doRelation?.po) ? doRelation?.po?.[0] : doRelation?.po;
    const spbRelation = Array.isArray(poRelation?.spb) ? poRelation?.spb?.[0] : poRelation?.spb;
    return spbRelation?.cabang_id ?? null;
  }
  if (docType === "return_spb") {
    const { data } = await supabase
      .from("return_spb")
      .select("spb:spb_id(cabang_id)")
      .eq("id", docId)
      .single();
    const spbRelation = Array.isArray((data as any)?.spb)
      ? (data as any)?.spb?.[0]
      : (data as any)?.spb;
    return spbRelation?.cabang_id ?? null;
  }
  return null;
}

/**
 * Daftar template approval yang bisa dipilih untuk dokumen SPB (atau turunan-
 * nya) ini — dipakai di fitur "ubah/perbarui template": StockOutModeratorEdit
 * Dialog untuk spb_po/spb_do/spb_invoice/return_spb, dan edit dialog SPB biasa
 * (app/(With Sidebar)/spb/page.tsx) untuk base spb (di sana cuma menentukan
 * nama-nama yang tercetak di slot tanda tangan, bukan approval digital).
 * Termasuk template scope cabang dokumen ini maupun template Global
 * (cabang_id null).
 */
export async function getStockOutApprovalTemplateOptions(
  docType: StockOutDocType,
  docId: number,
) {
  const auth = await requireModeratorOrAdmin();
  if ("error" in auth) return { error: auth.error, data: [] };
  const { supabase } = auth;

  const cabangId = await resolveStockOutCabangId(supabase, docType, docId);
  if (!cabangId) return { error: "Dokumen sumber tidak valid.", data: [] };

  const approvalType = STOCK_OUT_APPROVAL_TYPES[docType];
  const { data, error } = await supabase
    .from("approval_templates")
    .select("id, name, cabang_id")
    .eq("type", approvalType)
    .or(`cabang_id.eq.${cabangId},cabang_id.is.null`)
    .order("cabang_id", { ascending: false, nullsFirst: false })
    .order("updated_at", { ascending: false });

  if (error) return { error: error.message, data: [] };
  return { data: data || [] };
}

/**
 * Ambil ulang langkah approval dari sebuah template (bisa template yang
 * sedang dipakai — untuk "perbarui" kalau template-nya sudah diubah setelah
 * dokumen ini dibuat — atau template lain — untuk "ubah template"). Hasilnya
 * cuma di-preview di form Moderator Edit, belum disimpan sampai moderator
 * menekan "Simpan Moderator Edit".
 */
export async function previewStockOutApprovalFromTemplate(
  docType: StockOutDocType,
  docId: number,
  templateId: number,
) {
  const auth = await requireModeratorOrAdmin();
  if ("error" in auth) return { error: auth.error };
  const { supabase, user } = auth;

  const cabangId = await resolveStockOutCabangId(supabase, docType, docId);
  if (!cabangId) return { error: "Dokumen sumber tidak valid." };

  let steps = await buildStockOutApprovalFlow(supabase, docType, cabangId, user.id, templateId);
  // Base spb tidak punya approval digital — approvals-nya cuma dipakai untuk
  // slot tanda tangan cetak (maks 4, sama seperti createSpb).
  if (docType === "spb") steps = steps.slice(0, MAX_SIGNATURE_SLOTS);
  if (!steps.length) {
    return {
      error: "Template tidak ditemukan, tidak sesuai site, atau belum punya langkah approval.",
    };
  }
  return { data: steps };
}

function processStockOutApprovalStep(
  approvals: any[],
  userId: string,
  userProfile: any,
  action: "approved" | "rejected",
  notes?: string,
) {
  const updated = [...(approvals || [])];
  const idx = updated.findIndex(
    (a: any) => a.userid === userId && a.status === "pending",
  );
  if (idx === -1) return updated;

  updated[idx] = {
    ...updated[idx],
    status: action,
    processed_at: new Date().toISOString(),
    notes: notes || null,
    snapshot: {
      nama: userProfile?.nama || "",
      email: userProfile?.email || "",
      lokasi: userProfile?.cabang?.nama_cabang || "",
    },
  };

  return updated;
}

async function applySpbPosting(spbId: number, actorId: string) {
  const supabase = await createClient();
  return postSpbStockOut(supabase, spbId, actorId);
}

// Status SPB dihitung dari dokumen turunan (lib/spb-posting.ts), tidak lagi
// di-set langsung per aksi -- supaya tidak mundur karena urutan dokumen.
// Posting retur ada di lib/spb-posting.ts (postReturnSpb), sengaja bukan
// server action supaya tidak bisa dipanggil langsung dari browser.
export async function finalizeSpbDoStatus(spbDoId: number) {
  const supabase = await createClient();
  const { data: doHeader } = await supabase
    .from("spb_do")
    .select("spb_po:spb_po_id(spb_id)")
    .eq("id", spbDoId)
    .single();
  const po: any = Array.isArray((doHeader as any)?.spb_po)
    ? (doHeader as any).spb_po[0]
    : (doHeader as any)?.spb_po;
  await refreshSpbStatus(supabase, po?.spb_id);
}

export async function finalizeSpbInvoiceStatus(spbInvoiceId: number) {
  const supabase = await createClient();
  await refreshSpbStatus(supabase, await resolveSpbIdFromInvoice(supabase, spbInvoiceId));
}

export async function generateSpbKode(cabangId?: number) {
  const supabase = await createClient();

  let usedCabangId = cabangId;
  if (!usedCabangId) {
    const me = await getCurrentUserProfile();
    if (!me.profile?.cabang_id) {
      return { error: "Cabang user tidak ditemukan." };
    }
    usedCabangId = me.profile.cabang_id;
  }

  const { data: cabang, error: cabangError } = await supabase
    .from("cabang")
    .select("kode_cabang")
    .eq("id", usedCabangId)
    .single();

  if (cabangError) return { error: cabangError.message };

  const now = new Date();
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const cabangKode = (cabang?.kode_cabang || "XXX").toUpperCase();
  const prefix = `GMI${cabangKode}/${year}/${month}/`;

  const { data: latest, error: latestError } = await supabase
    .from("spb")
    .select("spb_no")
    .ilike("spb_no", `${prefix}%`)
    .order("spb_no", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (latestError) return { error: latestError.message };

  let seq = 1;
  if (latest?.spb_no) {
    const parts = latest.spb_no.split("/");
    seq = parseInt(parts[parts.length - 1] || "0", 10) + 1;
  }

  return { data: `${prefix}${formatNumber3(seq)}` };
}

export async function generateReturnKode() {
  const supabase = await createClient();

  const now = new Date();
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const prefix = `RTN/${year}/${month}/`;

  const { data: latest, error } = await supabase
    .from("return_spb")
    .select("rtn_kode")
    .ilike("rtn_kode", `${prefix}%`)
    .order("rtn_kode", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) return { error: error.message };

  let seq = 1;
  if (latest?.rtn_kode) {
    const parts = latest.rtn_kode.split("/");
    seq = parseInt(parts[parts.length - 1] || "0", 10) + 1;
  }

  return { data: `${prefix}${formatNumber3(seq)}` };
}

const SPB_SORT_COLUMNS: Record<string, string> = {
  spb_no: "spb_no",
  spb_no_wo: "spb_no_wo",
  spb_tanggal: "spb_tanggal",
  spb_kode_unit: "spb_kode_unit",
  spb_tipe_unit: "spb_tipe_unit",
  spb_brand: "spb_brand",
  spb_hm: "spb_hm",
  spb_gudang: "spb_gudang",
  spb_pic_gmi: "spb_pic_gmi",
  spb_pic_ppa: "spb_pic_ppa",
  spb_status: "spb_status",
  spb_base_status: "spb_base_status",
  spb_completing_status: "spb_completing_status",
};

const SPB_LIST_SELECT = "*, details:spb_details(*), cabang(nama_cabang)";
const SPB_LIST_STATUS_SELECT =
  "spb_base_status, spb_base_missing, spb_completing_status";

type SpbListParams = {
  search?: string;
  cabangIds?: number[];
  status?: string;
  baseStatus?: string;
  completingStatus?: string;
  dateFrom?: string;
  dateTo?: string;
  /** Kode unit / tipe unit / brand. */
  unit?: string;
  /** Part number / nama barang di item SPB. */
  barang?: string;
  page?: number;
  limit?: number;
  sort?: string;
};

export async function getSpbList(params?: SpbListParams) {
  const result = await querySpbList(params, true);
  // Fallback selama jendela deploy: kalau migration status SPB belum
  // dijalankan di DB, computed column-nya belum ada -> ulangi tanpa status
  // (filter/sort status ikut diabaikan) supaya daftar SPB tetap tampil.
  if (result.error && /spb_(base|completing)_/.test(result.error)) {
    return querySpbList(params, false);
  }
  return result;
}

async function querySpbList(
  params: SpbListParams | undefined,
  withStatus: boolean,
) {
  const supabase = await createClient();
  const page = params?.page ?? 1;
  const limit = params?.limit ?? 25;
  const from = (page - 1) * limit;

  // Bertipe `string` supaya parser tipe select supabase-js tidak dipakai
  // (string dinamis); hasil di-cast oleh pemanggil seperti sebelumnya.
  // Filter isi item lewat embed alias, tanpa ikut mengambil datanya.
  const barangEmbed = params?.barang
    ? ", barang_cocok:spb_details!inner(id)"
    : "";
  const select: string =
    (withStatus
      ? `${SPB_LIST_SELECT}, ${SPB_LIST_STATUS_SELECT}`
      : SPB_LIST_SELECT) + barangEmbed;
  let query = supabase
    .from("spb")
    .select(select, { count: "exact" })
    .eq("spb_is_deleted", false);

  const [sortKeyRaw, sortDirRaw] = (params?.sort || "").split(/_(asc|desc)$/);
  let sortColumn: string | undefined = SPB_SORT_COLUMNS[sortKeyRaw];
  if (!withStatus && sortColumn?.startsWith("spb_base_")) sortColumn = undefined;
  if (!withStatus && sortColumn?.startsWith("spb_completing_")) sortColumn = undefined;
  if (sortColumn) {
    query = query.order(sortColumn, { ascending: sortDirRaw === "asc" });
  } else {
    query = query.order("created_at", { ascending: false });
  }
  // Tiebreaker: SPB hasil import punya created_at kembar -> pagination stabil.
  query = query.order("id", { ascending: false });

  if (withStatus) {
    const base = params?.baseStatus;
    if (isSpbBaseStatus(base)) {
      query = query.eq("spb_base_status", base);
    }
    const completing = params?.completingStatus;
    if (isSpbCompletingStatus(completing)) {
      query = query.eq("spb_completing_status", completing);
    }
  }

  if (params?.search) {
    query = query.or(
      `spb_no.ilike.${orIlikePattern(params.search)},spb_no_wo.ilike.${orIlikePattern(params.search)},spb_pic_gmi.ilike.${orIlikePattern(params.search)},spb_pic_ppa.ilike.${orIlikePattern(params.search)}`,
    );
  }
  if (params?.cabangIds && params.cabangIds.length > 0) {
    query = query.in("cabang_id", params.cabangIds);
  }
  if (params?.unit) {
    const p = orIlikePattern(params.unit);
    query = query.or(
      `spb_kode_unit.ilike.${p},spb_tipe_unit.ilike.${p},spb_brand.ilike.${p}`,
    );
  }
  if (params?.barang) {
    const p = orIlikePattern(params.barang);
    query = query.or(
      `dtl_spb_part_number.ilike.${p},dtl_spb_part_name.ilike.${p}`,
      { referencedTable: "barang_cocok" },
    );
  }
  if (params?.status && params.status !== "all") {
    query = query.eq("spb_status", params.status);
  }
  if (params?.dateFrom) {
    query = query.gte("spb_tanggal", params.dateFrom);
  }
  if (params?.dateTo) {
    query = query.lte("spb_tanggal", params.dateTo);
  }

  const { data, error, count } = await query.range(from, from + limit - 1);
  if (error) return { data: [], count: 0, error: error.message };

  // Select dinamis -> tipe baris tidak bisa disimpulkan supabase-js.
  return {
    data: (data || []) as unknown as Record<string, unknown>[],
    count: count || 0,
    error: null as string | null,
  };
}

export async function getSpbByNo(spbNo: string) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("spb")
    .select(
      "*, details:spb_details(*), po:spb_po(*, details:spb_po_details(*)), return_headers:return_spb(*, details:return_spb_details(*))",
    )
    .eq("spb_no", spbNo)
    .eq("spb_is_deleted", false)
    .single();

  if (error) return { error: error.message };
  return { data };
}

export async function getSpbById(id: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("spb")
    .select(
      "*, details:spb_details(*), po:spb_po(*, details:spb_po_details(*)), return_headers:return_spb(*, details:return_spb_details(*))",
    )
    .eq("id", id)
    .eq("spb_is_deleted", false)
    .single();

  if (error) return { error: error.message };
  return { data };
}

// Kode/Tipe/Brand unit SPB wajib dari Data Master Unit (public.units): tipe &
// brand selalu diambil dari master, nilai ketikan dari client diabaikan.
async function resolveMasterUnit(
  supabase: Awaited<ReturnType<typeof createClient>>,
  kodeUnit: string | undefined,
) {
  const kode = kodeUnit?.trim();
  if (!kode) return { error: "Kode unit wajib dipilih." };

  const { data, error } = await supabase
    .from("units")
    .select("kode_unit, tipe_unit, brand")
    .eq("kode_unit", kode)
    .eq("is_active", true)
    .maybeSingle();

  if (error) return { error: error.message };
  if (!data) {
    return {
      error: `Kode unit "${kode}" tidak terdaftar / nonaktif di Data Master Unit.`,
    };
  }
  return {
    unit: {
      spb_kode_unit: data.kode_unit as string,
      spb_tipe_unit: data.tipe_unit as string,
      spb_brand: (data.brand as string | null) || null,
    },
  };
}

export async function createSpb(payload: CreateSpbPayload) {
  const supabase = await createClient();
  const me = await getCurrentUserProfile();
  if (me.error || !me.user) return { error: me.error || "Unauthorized" };

  const spbNo = payload.spb_no?.trim();
  if (!spbNo) {
    return { error: "Nomor SPB wajib diisi manual." };
  }

  const { data: existingSpb } = await supabase
    .from("spb")
    .select("id")
    .eq("spb_no", spbNo)
    .maybeSingle();

  if (existingSpb) {
    return { error: "Nomor SPB sudah digunakan. Gunakan nomor lain." };
  }

  if (!payload.items?.length) {
    return { error: "Minimal 1 item wajib diisi." };
  }

  const cabangId = payload.cabang_id || me.profile?.cabang_id;
  if (!cabangId) {
    return { error: "Cabang user tidak ditemukan." };
  }

  if (!payload.approval_template_id) {
    return { error: "Template approval wajib dipilih sebelum membuat SPB." };
  }

  // Approval digital untuk SPB sudah ditiadakan. Template approval tetap dipakai,
  // tapi cuma sebagai sumber data nama penanda tangan yang dicetak di bawah SPB
  // (maks 4 slot: 1 Yang Menyerahkan + s.d. 3 Mengetahui). Tanda tangan asli
  // dilakukan manual di atas kertas setelah dicetak.
  const approvals = (
    await buildStockOutApprovalFlow(
      supabase,
      "spb",
      cabangId,
      me.user.id,
      payload.approval_template_id,
    )
  ).slice(0, MAX_SIGNATURE_SLOTS);

  if (!approvals.length) {
    return {
      error: "Template approval SPB tidak ditemukan atau tidak sesuai site.",
    };
  }

  const seenItemKeys = new Set<string>();
  for (const item of payload.items) {
    if (!item.part_id || !item.dtl_spb_qty || item.dtl_spb_qty <= 0) {
      return { error: "Semua item harus valid dan qty > 0." };
    }
    if (item.dtl_spb_is_consignment && !item.dtl_spb_vendor_id) {
      return { error: `Vendor konsinyasi wajib dipilih untuk item ${item.dtl_spb_part_number}.` };
    }
    const key = `${item.dtl_spb_is_consignment ? item.dtl_spb_vendor_id : 0}:${item.part_id}`;
    if (seenItemKeys.has(key)) {
      return { error: `Part ${item.dtl_spb_part_number} dengan sumber yang sama tercantum lebih dari sekali.` };
    }
    seenItemKeys.add(key);
  }

  // Header = ringkasan sumber item: konsinyasi kalau ada item konsinyasi,
  // vendor header diisi hanya kalau semua item konsinyasi dari 1 vendor.
  const consignmentVendorIds = Array.from(
    new Set(
      payload.items
        .filter((i) => i.dtl_spb_is_consignment)
        .map((i) => Number(i.dtl_spb_vendor_id)),
    ),
  );
  const isConsignment = consignmentVendorIds.length > 0;

  const masterUnit = await resolveMasterUnit(supabase, payload.spb_kode_unit);
  if (!masterUnit.unit) return { error: masterUnit.error };

  const nowIsoStr = new Date().toISOString();

  const { data: spbHeader, error: spbErr } = await supabase
    .from("spb")
    .insert({
      spb_no: spbNo,
      spb_tanggal: payload.spb_tanggal,
      spb_no_wo: payload.spb_no_wo || null,
      spb_section: payload.spb_section || null,
      spb_pic_gmi: payload.spb_pic_gmi || me.profile?.nama || null,
      spb_pic_ppa: payload.spb_pic_ppa || null,
      ...masterUnit.unit,
      spb_hm: payload.spb_hm || null,
      spb_problem_remark: payload.spb_problem_remark || null,
      spb_status: "DONE QUOT",
      spb_gudang:
        payload.spb_gudang || (me.profile as any)?.cabang?.nama_cabang || null,
      cabang_id: cabangId,
      spb_pic: me.profile?.nama || null,
      approval_template_id: payload.approval_template_id,
      approvals,
      approval_status: "completed",
      completed_at: nowIsoStr,
      created_by: me.user.id,
      ...(isConsignment
        ? {
            spb_is_consignment: true,
            spb_vendor_id: consignmentVendorIds.length === 1 ? consignmentVendorIds[0] : null,
          }
        : {}),
    })
    .select()
    .single();

  if (spbErr || !spbHeader)
    return { error: spbErr?.message || "Gagal membuat SPB." };

  const detailRows = payload.items.map((item) => ({
    spb_id: spbHeader.id,
    part_id: item.part_id,
    dtl_spb_part_number: item.dtl_spb_part_number,
    dtl_spb_part_name: item.dtl_spb_part_name,
    dtl_spb_part_satuan: item.dtl_spb_part_satuan,
    dtl_spb_qty: item.dtl_spb_qty,
    dtl_spb_is_consignment: Boolean(item.dtl_spb_is_consignment),
    dtl_spb_vendor_id: item.dtl_spb_is_consignment ? item.dtl_spb_vendor_id : null,
  }));

  const { error: detailErr } = await supabase
    .from("spb_details")
    .insert(detailRows);
  if (detailErr) {
    await supabase.from("spb").delete().eq("id", spbHeader.id);
    return { error: detailErr.message };
  }

  // Stock langsung dikurangi begitu SPB dibuat (tidak lagi menunggu approval).
  const postingRes = await applySpbPosting(spbHeader.id, me.user.id);
  if (postingRes.error) {
    await supabase.from("spb").delete().eq("id", spbHeader.id);
    return { error: postingRes.error };
  }

  revalidateStockOutPaths();
  return { success: true, data: spbHeader };
}

export async function updateSpb(
  id: number,
  payload: Partial<{
    spb_no_wo: string;
    spb_section: string;
    spb_pic_ppa: string;
    spb_kode_unit: string;
    spb_tipe_unit: string;
    spb_brand: string;
    spb_hm: number;
    spb_problem_remark: string;
    spb_status: string;
    // Dikirim bersamaan (lihat previewStockOutApprovalFromTemplate) supaya
    // approval_template_id tidak pernah tersimpan tanpa approvals yang sesuai
    // — dipakai fitur "ubah/perbarui template" di app/(With Sidebar)/spb/page.tsx
    // untuk menyesuaikan nama-nama di slot tanda tangan cetak tanpa cancel &
    // buat ulang SPB.
    approval_template_id: number;
    approvals: any[];
  }>,
) {
  const auth = await requireModeratorOrAdmin();
  if ("error" in auth) return { error: auth.error };

  const { supabase } = auth;

  // Unit: tipe/brand tidak pernah dari ketikan client. Kode diganti -> wajib
  // dari master & tipe/brand ikut master; kode tetap (termasuk kode lama yang
  // belum ada di master) -> unit SPB dibiarkan apa adanya.
  const { spb_kode_unit, ...rest } = payload;
  delete rest.spb_tipe_unit;
  delete rest.spb_brand;
  let unitPatch = {};
  if (spb_kode_unit !== undefined) {
    const { data: current, error: currentErr } = await supabase
      .from("spb")
      .select("spb_kode_unit")
      .eq("id", id)
      .single();
    if (currentErr || !current) return { error: "SPB tidak ditemukan." };

    if (spb_kode_unit.trim() !== (current.spb_kode_unit || "").trim()) {
      const masterUnit = await resolveMasterUnit(supabase, spb_kode_unit);
      if (!masterUnit.unit) return { error: masterUnit.error };
      unitPatch = masterUnit.unit;
    }
  }

  const { error } = await supabase
    .from("spb")
    .update({ ...rest, ...unitPatch })
    .eq("id", id);

  if (error) return { error: error.message };
  revalidateStockOutPaths();
  return { success: true };
}

export async function deleteSpb(id: number) {
  const auth = await requireModeratorOrAdmin();
  if ("error" in auth) return { error: auth.error };

  const { supabase, user } = auth;

  const { data: header, error: headerErr } = await supabase
    .from("spb")
    .select("id, spb_no, cabang_id, spb_status")
    .eq("id", id)
    .single();
  if (headerErr || !header)
    return { error: headerErr?.message || "SPB tidak ditemukan." };

  const { count: pendingReturns } = await supabase
    .from("return_spb")
    .select("id", { count: "exact", head: true })
    .eq("spb_id", id)
    .eq("approval_status", "open");
  if (pendingReturns && pendingReturns > 0) {
    return { error: "SPB ini punya Return SPB yang masih menunggu approval. Selesaikan/tolak dulu." };
  }

  const rekonsilKode = await findSpbRekonsil(supabase, id);
  if (rekonsilKode) {
    return { error: `SPB ini sudah masuk Rekonsil Konsinyasi ${rekonsilKode}. Hapus rekonsilnya dulu.` };
  }

  // SPB CANCELLED: stoknya sudah dikembalikan saat cancel -> jangan dobel.
  if (header.spb_status !== "CANCELLED") {
    // Claim dulu (tandai CANCELLED secara kondisional) supaya request ganda
    // tidak mengembalikan stok dua kali.
    const { data: claimed, error: claimErr } = await supabase
      .from("spb")
      .update({ spb_status: "CANCELLED" })
      .eq("id", id)
      .neq("spb_status", "CANCELLED")
      .select("id");
    if (claimErr) return { error: claimErr.message };
    if (claimed && claimed.length > 0) {
      await returnSpbOutstandingStock(supabase, {
        spbId: id,
        spbNo: header.spb_no,
        cabangId: header.cabang_id,
        actorId: user.id,
        type: "SPB_ROLLBACK",
        note: "Rollback due to SPB delete (qty yang belum diretur)",
      });
    }
  }

  const { error: delErr } = await supabase.from("spb").delete().eq("id", id);

  if (delErr) return { error: delErr.message };

  revalidateStockOutPaths();
  return { success: true };
}

const SPB_PO_SORT_COLUMNS: Record<string, string> = {
  po_no: "po_no",
  so_no: "so_no",
  so_date: "so_date",
  approval_status: "approval_status",
  created_at: "created_at",
};

export async function getSpbPoList(params?: {
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  /** Lokasi = cabang SPB asal. */
  cabangIds?: number[];
  /** Part number / nama barang di item PO. */
  barang?: string;
  page?: number;
  limit?: number;
  sort?: string;
}) {
  const supabase = await createClient();
  const page = params?.page ?? 1;
  const limit = params?.limit ?? 25;
  const from = (page - 1) * limit;

  const filterCabang = !!params?.cabangIds?.length;
  // Filter isi item lewat embed alias, tanpa ikut mengambil datanya.
  const barangEmbed = params?.barang
    ? ", barang_cocok:spb_po_details!inner(id, dtl:spb_dtl_id!inner(id))"
    : "";
  const select: string = `*, spb:spb_id${filterCabang ? "!inner" : ""}(id, spb_no, spb_tanggal, spb_status, spb_gudang, cabang_id), details:spb_po_details(*)${barangEmbed}`;
  let query = supabase.from("spb_po").select(select, { count: "exact" });

  if (filterCabang) query = query.in("spb.cabang_id", params!.cabangIds!);
  if (params?.barang) {
    query = query.or(
      `dtl_spb_part_number.ilike.${orIlikePattern(params.barang)},dtl_spb_part_name.ilike.${orIlikePattern(params.barang)}`,
      { referencedTable: "barang_cocok.dtl" },
    );
  }

  const [sortKeyRaw, sortDirRaw] = (params?.sort || "").split(/_(asc|desc)$/);
  const sortColumn = SPB_PO_SORT_COLUMNS[sortKeyRaw];
  if (sortColumn) {
    query = query.order(sortColumn, { ascending: sortDirRaw === "asc" });
  } else {
    query = query.order("created_at", { ascending: false });
  }
  // Tiebreaker: SPB hasil import punya created_at kembar -> pagination stabil.
  query = query.order("id", { ascending: false });

  if (params?.search) {
    query = query.or(
      `po_no.ilike.${orIlikePattern(params.search)},so_no.ilike.${orIlikePattern(params.search)}`,
    );
  }
  if (params?.dateFrom) {
    query = query.gte("so_date", params.dateFrom);
  }
  if (params?.dateTo) {
    query = query.lte("so_date", params.dateTo);
  }

  const { data, error, count } = await query.range(from, from + limit - 1);
  if (error) return { data: [], count: 0, error: error.message };

  return { data: data || [], count: count || 0, error: null as string | null };
}

// Satu No PO customer sering mencakup banyak SPB (sampai ±30), jadi SPB-PO
// dibuat sekaligus: tiap SPB tetap jadi satu baris spb_po sendiri dengan
// po_no/so_no/so_date yang sama. Semua divalidasi dulu, lalu header & detail
// masing-masing di-insert dalam satu statement (all-or-nothing per tabel).
export async function createSpbPo(payload: {
  po_no: string;
  so_no?: string;
  so_date?: string;
  spbs: { spb_id: number; details: { spb_dtl_id: number }[] }[];
}) {
  const supabase = await createClient();
  const me = await getCurrentUserProfile();
  if (me.error || !me.user) return { error: me.error || "Unauthorized" };

  const poNo = payload.po_no?.trim();
  if (!poNo) return { error: "No PO wajib diisi." };
  if (!payload.spbs?.length) return { error: "Pilih minimal 1 SPB." };

  const spbIds = payload.spbs.map((s) => s.spb_id);
  if (new Set(spbIds).size !== spbIds.length) {
    return { error: "Ada SPB yang dipilih lebih dari sekali." };
  }

  const { data: spbHeaders, error: spbErr } = await supabase
    .from("spb")
    .select("id, spb_no, cabang_id, spb_status, spb_is_deleted")
    .in("id", spbIds);
  if (spbErr) return { error: spbErr.message };

  const spbById = new Map((spbHeaders || []).map((s: any) => [s.id, s]));
  for (const entry of payload.spbs) {
    const spb: any = spbById.get(entry.spb_id);
    if (!spb?.cabang_id || spb.spb_is_deleted) {
      return { error: "Ada SPB sumber yang tidak valid." };
    }
    if (spb.spb_status === "CANCELLED") {
      return { error: `SPB ${spb.spb_no} sudah dibatalkan.` };
    }
    if (!entry.details?.length) {
      return { error: `Pilih minimal 1 item untuk SPB ${spb.spb_no}.` };
    }
  }

  const dtlIdsBySpb = new Map(
    payload.spbs.map((s) => [
      s.spb_id,
      Array.from(new Set(s.details.map((d) => d.spb_dtl_id))),
    ]),
  );
  const allDtlIds = Array.from(dtlIdsBySpb.values()).flat();
  const { data: ownDetails, error: dtlErr } = await supabase
    .from("spb_details")
    .select("id, spb_id")
    .in("id", allDtlIds);
  if (dtlErr) return { error: dtlErr.message };
  const dtlOwner = new Map((ownDetails || []).map((d: any) => [d.id, d.spb_id]));
  for (const [spbId, dtlIds] of dtlIdsBySpb) {
    if (dtlIds.some((id) => dtlOwner.get(id) !== spbId)) {
      return {
        error: `Ada item yang bukan bagian dari SPB ${(spbById.get(spbId) as any)?.spb_no}.`,
      };
    }
  }

  // UNIQUE(spb_id, po_no) -- cek dulu supaya pesannya jelas SPB mana.
  const { data: existing } = await supabase
    .from("spb_po")
    .select("spb_id")
    .eq("po_no", poNo)
    .in("spb_id", spbIds);
  if (existing?.length) {
    const dupNos = existing.map((e: any) => (spbById.get(e.spb_id) as any)?.spb_no);
    return {
      error: `No PO ${poNo} sudah terpasang di SPB: ${dupNos.join(", ")}.`,
    };
  }

  // SPB PO tidak punya approval digital -- langsung 'completed' saat dibuat
  // (lihat komentar serupa di createSpb; berbeda dengan spb, print SPB PO
  // tidak baca approvals sama sekali, jadi template tidak perlu dipertahankan).
  const completedAt = new Date().toISOString();
  const { data: poHeaders, error: poErr } = await supabase
    .from("spb_po")
    .insert(
      spbIds.map((spb_id) => ({
        spb_id,
        po_no: poNo,
        so_no: payload.so_no?.trim() || null,
        so_date: payload.so_date || null,
        approvals: [],
        approval_status: "completed",
        completed_at: completedAt,
      })),
    )
    .select("id, spb_id");

  if (poErr || !poHeaders?.length)
    return { error: poErr?.message || "Gagal membuat SPB PO." };

  const rows = poHeaders.flatMap((h: any) =>
    (dtlIdsBySpb.get(h.spb_id) || []).map((spb_dtl_id) => ({
      spb_po_id: h.id,
      spb_dtl_id,
    })),
  );
  const { error: rowsErr } = await supabase.from("spb_po_details").insert(rows);
  if (rowsErr) {
    await supabase
      .from("spb_po")
      .delete()
      .in(
        "id",
        poHeaders.map((h: any) => h.id),
      );
    return { error: rowsErr.message };
  }

  await Promise.all(spbIds.map((id) => refreshSpbStatus(supabase, id)));

  revalidateStockOutPaths();
  return { success: true, count: poHeaders.length };
}

export async function updateSpbPo(
  id: number,
  payload: Partial<{ so_no: string | null; so_date: string | null }>,
) {
  const auth = await requireModeratorOrAdmin();
  if ("error" in auth) return { error: auth.error };

  const { supabase } = auth;
  const { error } = await supabase.from("spb_po").update(payload).eq("id", id);

  if (error) return { error: error.message };
  revalidateStockOutPaths();
  return { success: true };
}

const SPB_DO_SORT_COLUMNS: Record<string, string> = {
  do_no: "do_no",
  do_date: "do_date",
  do_status_part: "do_status_part",
  do_pic: "do_pic",
  approval_status: "approval_status",
  created_at: "created_at",
};

export async function getSpbDoList(params?: {
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  /** Lokasi = cabang SPB asal. */
  cabangIds?: number[];
  /** Status part (teks bebas, mis. DELIVERED). */
  statusPart?: string;
  page?: number;
  limit?: number;
  sort?: string;
}) {
  const supabase = await createClient();
  const page = params?.page ?? 1;
  const limit = params?.limit ?? 25;
  const from = (page - 1) * limit;

  const filterCabang = !!params?.cabangIds?.length;
  const inner = filterCabang ? "!inner" : "";
  const select: string = `*, po:spb_po_id${inner}(id, po_no, so_no, spb:spb_id${inner}(id, spb_no, spb_gudang, spb_status, cabang_id)), details:spb_do_details(*)`;
  let query = supabase.from("spb_do").select(select, { count: "exact" });

  if (filterCabang) query = query.in("po.spb.cabang_id", params!.cabangIds!);
  if (params?.statusPart) {
    query = query.ilike("do_status_part", `%${params.statusPart}%`);
  }

  const [sortKeyRaw, sortDirRaw] = (params?.sort || "").split(/_(asc|desc)$/);
  const sortColumn = SPB_DO_SORT_COLUMNS[sortKeyRaw];
  if (sortColumn) {
    query = query.order(sortColumn, { ascending: sortDirRaw === "asc" });
  } else {
    query = query.order("created_at", { ascending: false });
  }
  // Tiebreaker: SPB hasil import punya created_at kembar -> pagination stabil.
  query = query.order("id", { ascending: false });

  if (params?.search) {
    query = query.or(
      `do_no.ilike.${orIlikePattern(params.search)},do_pic.ilike.${orIlikePattern(params.search)}`,
    );
  }
  if (params?.dateFrom) {
    query = query.gte("do_date", params.dateFrom);
  }
  if (params?.dateTo) {
    query = query.lte("do_date", params.dateTo);
  }

  const { data, error, count } = await query.range(from, from + limit - 1);
  if (error) return { data: [], count: 0, error: error.message };

  return { data: data || [], count: count || 0, error: null as string | null };
}

export async function createSpbDo(payload: {
  spb_po_id: number;
  do_no: string;
  do_date?: string;
  do_status_part?: string;
  do_pic?: string;
  details: { spb_po_dtl_id: number }[];
}) {
  const supabase = await createClient();
  const me = await getCurrentUserProfile();
  if (me.error || !me.user) return { error: me.error || "Unauthorized" };

  if (!payload.details?.length)
    return { error: "Pilih minimal 1 item PO detail." };

  const { data: poHeader } = await supabase
    .from("spb_po")
    .select("id, spb:spb_id(cabang_id)")
    .eq("id", payload.spb_po_id)
    .single();

  const spbRelation = Array.isArray((poHeader as any)?.spb)
    ? (poHeader as any)?.spb?.[0]
    : (poHeader as any)?.spb;
  const cabangId = spbRelation?.cabang_id;
  if (!cabangId) {
    return { error: "PO sumber tidak valid." };
  }
  const poDtlIds = Array.from(new Set(payload.details.map((d) => d.spb_po_dtl_id)));
  const { data: ownPoDetails } = await supabase
    .from("spb_po_details")
    .select("id")
    .eq("spb_po_id", payload.spb_po_id)
    .in("id", poDtlIds);
  if ((ownPoDetails || []).length !== poDtlIds.length) {
    return { error: "Ada item yang bukan bagian dari SPB PO ini." };
  }

  // SPB DO tidak punya approval digital -- langsung 'completed' saat dibuat,
  // sama seperti SPB PO (lihat komentar di createSpbPo).
  const { data: doHeader, error: doErr } = await supabase
    .from("spb_do")
    .insert({
      spb_po_id: payload.spb_po_id,
      do_no: payload.do_no,
      do_date: payload.do_date || null,
      do_status_part: payload.do_status_part || "DELIVERED",
      do_pic: payload.do_pic || null,
      approvals: [],
      approval_status: "completed",
      completed_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (doErr || !doHeader)
    return { error: doErr?.message || "Gagal membuat SPB DO." };

  const rows = payload.details.map((d) => ({
    spb_do_id: doHeader.id,
    spb_po_dtl_id: d.spb_po_dtl_id,
  }));
  const { error: rowsErr } = await supabase.from("spb_do_details").insert(rows);
  if (rowsErr) {
    await supabase.from("spb_do").delete().eq("id", doHeader.id);
    return { error: rowsErr.message };
  }

  await finalizeSpbDoStatus(doHeader.id);

  revalidateStockOutPaths();
  return { success: true, data: doHeader };
}

export async function updateSpbDo(
  id: number,
  payload: Partial<{
    do_date: string | null;
    do_status_part: string | null;
    do_pic: string | null;
  }>,
) {
  const auth = await requireModeratorOrAdmin();
  if ("error" in auth) return { error: auth.error };

  const { supabase } = auth;
  const { error } = await supabase.from("spb_do").update(payload).eq("id", id);

  if (error) return { error: error.message };
  revalidateStockOutPaths();
  return { success: true };
}

const SPB_INVOICE_SORT_COLUMNS: Record<string, string> = {
  invoice_no: "invoice_no",
  invoice_date: "invoice_date",
  invoice_email_date: "invoice_email_date",
  approval_status: "approval_status",
  created_at: "created_at",
};

export async function getSpbInvoiceList(params?: {
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  /** Rentang Tanggal Email ke Site. */
  emailFrom?: string;
  emailTo?: string;
  /** Lokasi = cabang SPB asal. */
  cabangIds?: number[];
  approvalStatus?: string[];
  paymentStatus?: string[];
  page?: number;
  limit?: number;
  sort?: string;
}) {
  const supabase = await createClient();
  const page = params?.page ?? 1;
  const limit = params?.limit ?? 25;
  const from = (page - 1) * limit;

  const filterCabang = !!params?.cabangIds?.length;
  const inner = filterCabang ? "!inner" : "";
  const select: string = `*, do:spb_do_id${inner}(id, do_no, po:spb_po_id${inner}(id, po_no, spb:spb_id${inner}(id, spb_no, spb_status, cabang_id))), details:spb_invoice_details(*)`;
  let query = supabase.from("spb_invoice").select(select, { count: "exact" });

  if (filterCabang) query = query.in("do.po.spb.cabang_id", params!.cabangIds!);
  if (params?.approvalStatus?.length)
    query = query.in("approval_status", params.approvalStatus);
  if (params?.paymentStatus?.length)
    query = query.in("payment_status", params.paymentStatus);
  if (params?.emailFrom) query = query.gte("invoice_email_date", params.emailFrom);
  if (params?.emailTo) query = query.lte("invoice_email_date", params.emailTo);

  const [sortKeyRaw, sortDirRaw] = (params?.sort || "").split(/_(asc|desc)$/);
  const sortColumn = SPB_INVOICE_SORT_COLUMNS[sortKeyRaw];
  if (sortColumn) {
    query = query.order(sortColumn, { ascending: sortDirRaw === "asc" });
  } else {
    query = query.order("created_at", { ascending: false });
  }
  // Tiebreaker: SPB hasil import punya created_at kembar -> pagination stabil.
  query = query.order("id", { ascending: false });

  if (params?.search) {
    query = query.or(`invoice_no.ilike.${orIlikePattern(params.search)}`);
  }
  if (params?.dateFrom) {
    query = query.gte("invoice_date", params.dateFrom);
  }
  if (params?.dateTo) {
    query = query.lte("invoice_date", params.dateTo);
  }

  const { data, error, count } = await query.range(from, from + limit - 1);
  if (error) return { data: [], count: 0, error: error.message };

  return { data: data || [], count: count || 0, error: null as string | null };
}

export async function createSpbInvoice(payload: {
  spb_do_id: number;
  invoice_no: string;
  invoice_date?: string;
  invoice_email_date?: string;
  approval_template_id: number;
  details: { spb_do_dtl_id: number; invoice_qty?: number }[];
}) {
  const supabase = await createClient();
  const me = await getCurrentUserProfile();
  if (me.error || !me.user) return { error: me.error || "Unauthorized" };

  if (!payload.details?.length)
    return { error: "Pilih minimal 1 item DO detail." };

  if (!payload.approval_template_id) {
    return {
      error: "Template approval wajib dipilih sebelum membuat SPB Invoice.",
    };
  }

  const { data: doHeader } = await supabase
    .from("spb_do")
    .select("id, po:spb_po_id(spb:spb_id(cabang_id))")
    .eq("id", payload.spb_do_id)
    .single();

  const poRelation = Array.isArray((doHeader as any)?.po)
    ? (doHeader as any)?.po?.[0]
    : (doHeader as any)?.po;
  const spbRelation = Array.isArray(poRelation?.spb)
    ? poRelation?.spb?.[0]
    : poRelation?.spb;
  const cabangId = spbRelation?.cabang_id;
  if (!cabangId) {
    return { error: "DO sumber tidak valid." };
  }

  const approvals = await buildStockOutApprovalFlow(
    supabase,
    "spb_invoice",
    cabangId,
    me.user.id,
    payload.approval_template_id,
  );

  if (!approvals.length) {
    return {
      error:
        "Template approval SPB Invoice tidak ditemukan atau tidak sesuai site.",
    };
  }

  const { data: invHeader, error: invErr } = await supabase
    .from("spb_invoice")
    .insert({
      spb_do_id: payload.spb_do_id,
      invoice_no: payload.invoice_no,
      invoice_date: payload.invoice_date || null,
      invoice_email_date: payload.invoice_email_date || null,
      approval_template_id: payload.approval_template_id,
      approvals,
      approval_status: "open",
    })
    .select()
    .single();

  if (invErr || !invHeader)
    return { error: invErr?.message || "Gagal membuat invoice." };

  const rows = payload.details.map((d) => ({
    spb_invoice_id: invHeader.id,
    spb_do_dtl_id: d.spb_do_dtl_id,
    invoice_qty: d.invoice_qty || null,
  }));

  const { error: rowsErr } = await supabase
    .from("spb_invoice_details")
    .insert(rows);
  if (rowsErr) {
    await supabase.from("spb_invoice").delete().eq("id", invHeader.id);
    return { error: rowsErr.message };
  }

  revalidateStockOutPaths();
  return { success: true, data: invHeader };
}

const RETURN_SPB_SORT_COLUMNS: Record<string, string> = {
  rtn_kode: "rtn_kode",
  rtn_tanggal: "rtn_tanggal",
  rtn_status: "rtn_status",
  approval_status: "approval_status",
};

export async function getReturnSpbList(params?: {
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  /** Lokasi = cabang SPB asal. */
  cabangIds?: number[];
  approvalStatus?: string[];
  /** Part number / nama barang yang diretur. */
  barang?: string;
  page?: number;
  limit?: number;
  sort?: string;
}) {
  const supabase = await createClient();
  const page = params?.page ?? 1;
  const limit = params?.limit ?? 25;
  const from = (page - 1) * limit;

  const filterCabang = !!params?.cabangIds?.length;
  // Filter isi item lewat embed alias, tanpa ikut mengambil datanya.
  const barangEmbed = params?.barang
    ? ", barang_cocok:return_spb_details!inner(id, part:part_id!inner(id))"
    : "";
  const select: string = `*, spb:spb_id${filterCabang ? "!inner" : ""}(id, spb_no, spb_status, cabang_id), details:return_spb_details(*)${barangEmbed}`;
  let query = supabase.from("return_spb").select(select, { count: "exact" });

  if (filterCabang) query = query.in("spb.cabang_id", params!.cabangIds!);
  if (params?.approvalStatus?.length)
    query = query.in("approval_status", params.approvalStatus);
  if (params?.barang) {
    query = query.or(
      `part_number.ilike.${orIlikePattern(params.barang)},part_name.ilike.${orIlikePattern(params.barang)}`,
      { referencedTable: "barang_cocok.part" },
    );
  }

  const [sortKeyRaw, sortDirRaw] = (params?.sort || "").split(/_(asc|desc)$/);
  const sortColumn = RETURN_SPB_SORT_COLUMNS[sortKeyRaw];
  if (sortColumn) {
    query = query.order(sortColumn, { ascending: sortDirRaw === "asc" });
  } else {
    query = query.order("created_at", { ascending: false });
  }
  // Tiebreaker: SPB hasil import punya created_at kembar -> pagination stabil.
  query = query.order("id", { ascending: false });

  if (params?.search) {
    query = query.or(`rtn_kode.ilike.${orIlikePattern(params.search)}`);
  }
  if (params?.dateFrom) {
    query = query.gte("rtn_tanggal", params.dateFrom);
  }
  if (params?.dateTo) {
    query = query.lte("rtn_tanggal", params.dateTo);
  }

  const { data, error, count } = await query.range(from, from + limit - 1);
  if (error) return { data: [], count: 0, error: error.message };

  return { data: data || [], count: count || 0, error: null as string | null };
}

export async function getReturnSpbByKode(kode: string) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("return_spb")
    .select("*, spb:spb_id(*), details:return_spb_details(*)")
    .eq("rtn_kode", kode)
    .single();

  if (error) return { error: error.message };
  return { data };
}

export async function createReturnSpb(payload: {
  rtn_kode: string;
  spb_id: number;
  approval_template_id: number;
  rtn_tanggal: string;
  rtn_note?: string;
  details: { spb_dtl_id: number; part_id: number; qty_return: number }[];
}) {
  const supabase = await createClient();
  const me = await getCurrentUserProfile();
  if (me.error || !me.user) return { error: me.error || "Unauthorized" };

  const rtnKode = payload.rtn_kode?.trim();
  if (!rtnKode) {
    return { error: "Kode Return wajib diisi manual." };
  }

  const { data: existingReturn } = await supabase
    .from("return_spb")
    .select("id")
    .eq("rtn_kode", rtnKode)
    .maybeSingle();

  if (existingReturn) {
    return { error: "Kode Return sudah digunakan. Gunakan kode lain." };
  }

  if (!payload.details?.length) {
    return { error: "Minimal 1 item return wajib diisi." };
  }

  const { data: spbHeader, error: spbErr } = await supabase
    .from("spb")
    .select("id, spb_no, cabang_id, spb_status")
    .eq("id", payload.spb_id)
    .single();

  if (spbErr || !spbHeader)
    return { error: spbErr?.message || "SPB tidak ditemukan." };
  if (spbHeader.spb_status === "CANCELLED") {
    return { error: "SPB sudah dibatalkan (stok sudah dikembalikan), tidak bisa diretur." };
  }

  if (!payload.approval_template_id) {
    return {
      error: "Template approval wajib dipilih sebelum membuat Return SPB.",
    };
  }

  const approvals = await buildStockOutApprovalFlow(
    supabase,
    "return_spb",
    spbHeader.cabang_id,
    me.user.id,
    payload.approval_template_id,
  );

  if (!approvals.length) {
    return {
      error:
        "Template approval Return SPB tidak ditemukan atau tidak sesuai site.",
    };
  }

  const toReturnRows: Array<{
    spb_dtl_id: number;
    part_id: number;
    qty: number;
  }> = [];
  const activeDetails = payload.details.filter((d) => d.qty_return && d.qty_return > 0);
  if (activeDetails.some((d) => !Number.isInteger(Number(d.qty_return)))) {
    return { error: "Qty return harus bilangan bulat." };
  }
  const dtlIds = Array.from(new Set(activeDetails.map((d) => d.spb_dtl_id)));
  const rekonsilKode = dtlIds.length ? await findSpbRekonsil(supabase, payload.spb_id, dtlIds) : null;
  if (rekonsilKode) {
    return { error: `Item SPB ini sudah masuk Rekonsil Konsinyasi ${rekonsilKode}, tidak bisa diretur.` };
  }
  const { data: spbDetails } = dtlIds.length
    ? await supabase
        .from("spb_details")
        .select("id, part_id, dtl_spb_part_number, dtl_spb_qty, dtl_spb_qty_returned")
        .eq("spb_id", payload.spb_id)
        .in("id", dtlIds)
    : { data: [] as any[] };
  const detailById = new Map((spbDetails || []).map((d: any) => [d.id, d]));
  // Retur lain yang masih menunggu approval ikut mengurangi sisa, supaya dua
  // retur pending tidak sama-sama mengembalikan qty yang sama.
  const { data: pendingRows } = dtlIds.length
    ? await supabase
        .from("return_spb_details")
        .select("spb_dtl_id, dtl_rtn_qty_return, return_spb!inner(approval_status)")
        .in("spb_dtl_id", dtlIds)
        .eq("return_spb.approval_status", "open")
    : { data: [] as any[] };
  const pendingByDtl = new Map<number, number>();
  for (const r of pendingRows || []) {
    pendingByDtl.set(r.spb_dtl_id, (pendingByDtl.get(r.spb_dtl_id) || 0) + Number(r.dtl_rtn_qty_return || 0));
  }
  const requestedByDtl = new Map<number, number>();
  for (const d of activeDetails) {
    const spbDetail: any = detailById.get(d.spb_dtl_id);
    if (!spbDetail) {
      return { error: `Detail SPB ${d.spb_dtl_id} bukan bagian dari SPB ini.` };
    }
    requestedByDtl.set(d.spb_dtl_id, (requestedByDtl.get(d.spb_dtl_id) || 0) + Number(d.qty_return));
    // part diambil dari detail SPB, bukan payload.
    toReturnRows.push({
      spb_dtl_id: d.spb_dtl_id,
      part_id: spbDetail.part_id,
      qty: Number(d.qty_return),
    });
  }
  for (const [dtlId, qty] of requestedByDtl) {
    const spbDetail: any = detailById.get(dtlId);
    const maxReturn =
      (spbDetail.dtl_spb_qty || 0) -
      (spbDetail.dtl_spb_qty_returned || 0) -
      (pendingByDtl.get(dtlId) || 0);
    if (qty > maxReturn) {
      return {
        error: `Qty return ${spbDetail.dtl_spb_part_number} (${qty}) melebihi sisa yang bisa diretur (${Math.max(0, maxReturn)}, sudah termasuk retur lain yang menunggu approval).`,
      };
    }
  }

  if (!toReturnRows.length) {
    return { error: "Qty return belum diisi." };
  }

  const { data: returnHeader, error: returnErr } = await supabase
    .from("return_spb")
    .insert({
      rtn_kode: rtnKode,
      spb_id: payload.spb_id,
      rtn_tanggal: payload.rtn_tanggal,
      rtn_note: payload.rtn_note || null,
      rtn_status: "DRAFT",
      approval_template_id: payload.approval_template_id,
      approvals,
      approval_status: "open",
    })
    .select()
    .single();

  if (returnErr || !returnHeader) {
    return { error: returnErr?.message || "Gagal membuat Return SPB." };
  }

  const detailRows = toReturnRows.map((d) => ({
    rtn_id: returnHeader.id,
    spb_dtl_id: d.spb_dtl_id,
    part_id: d.part_id,
    dtl_rtn_qty_return: d.qty,
  }));

  const { error: rtnDetailErr } = await supabase
    .from("return_spb_details")
    .insert(detailRows);
  if (rtnDetailErr) {
    await supabase.from("return_spb").delete().eq("id", returnHeader.id);
    return { error: rtnDetailErr.message };
  }

  revalidateStockOutPaths();
  return { success: true, data: returnHeader };
}

export async function getStockOutApprovalTemplates(
  docType: StockOutDocType,
  cabangId?: number,
) {
  const supabase = await createClient();
  const type = STOCK_OUT_APPROVAL_TYPES[docType];

  let query = supabase
    .from("approval_templates")
    .select("id, name, cabang_id")
    .eq("type", type)
    .order("cabang_id", { ascending: false, nullsFirst: false })
    .order("name", { ascending: true });

  if (cabangId) {
    query = query.or(`cabang_id.eq.${cabangId},cabang_id.is.null`);
  }

  const { data, error } = await query;
  if (error) return { data: [], error: error.message };
  return { data: data || [], error: null as string | null };
}

export async function getApprovalTemplateSteps(templateId: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("approval_template_steps")
    .select(
      "id, step_order, approver_type, level, position_label, profiles(nama, email, cabang:cabang_id(nama_cabang))",
    )
    .eq("template_id", templateId)
    .order("step_order");

  if (error) return { data: [], error: error.message };
  return { data: data || [], error: null as string | null };
}

async function approveStockOutDocument(
  table: "spb" | "spb_po" | "spb_do" | "spb_invoice" | "return_spb",
  id: number,
  onComplete?: (
    id: number,
    actorId: string,
  ) => Promise<{ error?: string } | void>,
) {
  const supabase = await createClient();
  const me = await getCurrentUserProfile();
  if (me.error || !me.user) return { error: me.error || "Unauthorized" };

  const { data: row, error } = await supabase
    .from(table)
    .select("id, approvals, approval_status")
    .eq("id", id)
    .single();

  if (error || !row)
    return { error: error?.message || "Dokumen tidak ditemukan." };
  if (row.approval_status === "completed") return { success: true, data: row };
  if (row.approval_status === "rejected") {
    return { error: "Dokumen sudah berstatus rejected." };
  }

  const approvals = processStockOutApprovalStep(
    row.approvals || [],
    me.user.id,
    me.profile,
    "approved",
  );

  const stillPending = approvals.some((a: any) => a.status === "pending");
  const nextStatus = stillPending ? "open" : "completed";

  // Kondisional status 'open': dua klik di step terakhir hanya satu yang
  // lolos, jadi posting (retur stok) tidak jalan dua kali.
  const { data: updatedRows, error: updateErr } = await supabase
    .from(table)
    .update({
      approvals,
      approval_status: nextStatus,
      completed_at: stillPending ? null : new Date().toISOString(),
      rejection_reason: null,
    })
    .eq("id", id)
    .eq("approval_status", "open")
    .select("*");

  if (updateErr) return { error: updateErr.message };
  const updated = updatedRows?.[0];
  if (!updated) {
    return { error: "Dokumen ini baru saja diproses oleh request lain. Muat ulang halaman." };
  }

  if (!stillPending && onComplete) {
    const finalizeResult = await onComplete(id, me.user.id);
    if (finalizeResult?.error) {
      await supabase
        .from(table)
        .update({ approval_status: "open", completed_at: null, approvals: row.approvals })
        .eq("id", id);
      return { error: finalizeResult.error };
    }
  }

  revalidateStockOutPaths();
  return { success: true, data: updated };
}

async function rejectStockOutDocument(
  table: "spb" | "spb_po" | "spb_do" | "spb_invoice" | "return_spb",
  id: number,
  reason: string,
) {
  const supabase = await createClient();
  const me = await getCurrentUserProfile();
  if (me.error || !me.user) return { error: me.error || "Unauthorized" };

  const notes = reason?.trim();
  if (!notes) {
    return { error: "Alasan reject wajib diisi." };
  }

  const { data: row, error } = await supabase
    .from(table)
    .select("id, approvals, approval_status")
    .eq("id", id)
    .single();

  if (error || !row)
    return { error: error?.message || "Dokumen tidak ditemukan." };
  if (row.approval_status === "completed") {
    return { error: "Dokumen sudah completed dan tidak bisa direject." };
  }

  const approvals = processStockOutApprovalStep(
    row.approvals || [],
    me.user.id,
    me.profile,
    "rejected",
    notes,
  );

  const { data: updated, error: updateErr } = await supabase
    .from(table)
    .update({
      approvals,
      approval_status: "rejected",
      rejection_reason: notes,
      completed_at: null,
    })
    .eq("id", id)
    .select("*")
    .single();

  if (updateErr) return { error: updateErr.message };

  revalidateStockOutPaths();
  return { success: true, data: updated };
}

export async function cancelSpb(id: number, reason: string) {
  const auth = await requireModeratorOrAdmin();
  if ("error" in auth) return { error: auth.error };
  const { supabase, user } = auth;

  const notes = reason?.trim();
  if (!notes) {
    return { error: "Alasan cancel wajib diisi." };
  }

  const { data: header, error: headerErr } = await supabase
    .from("spb")
    .select("id, spb_no, cabang_id, spb_status")
    .eq("id", id)
    .single();
  if (headerErr || !header)
    return { error: headerErr?.message || "SPB tidak ditemukan." };

  if (header.spb_status === "CANCELLED") {
    return { error: "SPB ini sudah dibatalkan sebelumnya." };
  }

  const { count: poCount, error: poCountErr } = await supabase
    .from("spb_po")
    .select("id", { count: "exact", head: true })
    .eq("spb_id", id);
  if (poCountErr) return { error: poCountErr.message };
  if ((poCount || 0) > 0) {
    return {
      error:
        "SPB ini sudah punya PO/DO/Invoice turunan, tidak bisa dibatalkan. Hapus turunannya terlebih dahulu jika memang salah input.",
    };
  }

  const { count: pendingReturns } = await supabase
    .from("return_spb")
    .select("id", { count: "exact", head: true })
    .eq("spb_id", id)
    .eq("approval_status", "open");
  if (pendingReturns && pendingReturns > 0) {
    return { error: "SPB ini punya Return SPB yang masih menunggu approval. Selesaikan/tolak dulu." };
  }

  const rekonsilKode = await findSpbRekonsil(supabase, id);
  if (rekonsilKode) {
    return { error: `SPB ini sudah masuk Rekonsil Konsinyasi ${rekonsilKode}. Hapus rekonsilnya dulu.` };
  }

  // Claim (kondisional) dulu sebelum stok dikembalikan -> tidak dobel.
  const { data: claimed, error: updateErr } = await supabase
    .from("spb")
    .update({
      spb_status: "CANCELLED",
      cancelled_at: new Date().toISOString(),
      cancelled_by: user.id,
      cancel_reason: notes,
    })
    .eq("id", id)
    .neq("spb_status", "CANCELLED")
    .select("id");
  if (updateErr) return { error: updateErr.message };
  if (!claimed || claimed.length === 0) {
    return { error: "SPB ini sudah dibatalkan sebelumnya." };
  }

  // Hanya qty yang BELUM diretur yang dikembalikan (retur sudah mengembalikan
  // sebagian stok sendiri).
  await returnSpbOutstandingStock(supabase, {
    spbId: id,
    spbNo: header.spb_no,
    cabangId: header.cabang_id,
    actorId: user.id,
    type: "SPB_CANCEL",
    note: `Cancel SPB ${header.spb_no}: ${notes}`,
  });

  revalidateStockOutPaths();
  return { success: true };
}

export async function approveSpbInvoice(id: number) {
  return approveStockOutDocument("spb_invoice", id, async (docId) => {
    await finalizeSpbInvoiceStatus(docId);
  });
}

export async function rejectSpbInvoice(id: number, reason: string) {
  return rejectStockOutDocument("spb_invoice", id, reason);
}

export async function approveReturnSpb(id: number) {
  return approveStockOutDocument("return_spb", id, async (docId, actorId) => {
    const supabase = await createClient();
    const res = await postReturnSpb(supabase, docId, actorId);
    if (res.error) return { error: res.error };
  });
}

export async function rejectReturnSpb(id: number, reason: string) {
  return rejectStockOutDocument("return_spb", id, reason);
}

const SPB_REPORT_SORT_COLUMNS: Record<string, string> = {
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
const SPB_REPORT_TEXT_FILTER_COLUMNS = [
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

const SPB_REPORT_DATE_FILTER_COLUMNS = [
  "spb_tanggal",
  "spb_created_at",
  "po_created_at",
  "do_created_at",
  "invoice_date",
  "invoice_email_date",
] as const;

const SPB_REPORT_NUMBER_FILTER_COLUMNS = ["dtl_spb_qty", "spb_hm"] as const;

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

function escapeIlike(value: string) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export async function getSpbReport(params?: {
  search?: string;
  status?: "all" | "no_po" | "no_do" | "no_invoice";
  startDate?: string;
  endDate?: string;
  cabangIds?: number[];
  filters?: SpbReportFilters;
  page?: number;
  limit?: number;
  sort?: string;
}) {
  const supabase = await createClient();
  const page = params?.page ?? 1;
  const limit = params?.limit ?? 50;
  const from = (page - 1) * limit;

  let query = supabase.from("v_spb_report").select("*", { count: "exact" });

  const [sortKeyRaw, sortDirRaw] = (params?.sort || "").split(/_(asc|desc)$/);
  const sortColumn = SPB_REPORT_SORT_COLUMNS[sortKeyRaw];
  if (sortColumn) {
    query = query.order(sortColumn, { ascending: sortDirRaw === "asc" });
  } else {
    query = query.order("spb_created_at", { ascending: false });
  }
  // Tiebreaker: banyak baris (barang SPB / SPB import) punya tanggal kembar.
  query = query.order("spb_id", { ascending: false }).order("spb_dtl_id", { ascending: true });

  if (params?.search) {
    query = query.or(
      `spb_no.ilike.${orIlikePattern(params.search)},dtl_spb_part_number.ilike.${orIlikePattern(params.search)},dtl_spb_part_name.ilike.${orIlikePattern(params.search)},po_no.ilike.${orIlikePattern(params.search)},do_no.ilike.${orIlikePattern(params.search)},invoice_no.ilike.${orIlikePattern(params.search)}`,
    );
  }

  if (params?.startDate) {
    query = query.gte("spb_tanggal", params.startDate);
  }
  if (params?.endDate) {
    query = query.lte("spb_tanggal", params.endDate);
  }

  if (params?.status === "no_po") {
    query = query.is("po_no", null);
  }
  if (params?.status === "no_do") {
    query = query.not("po_no", "is", null).is("do_no", null);
  }
  if (params?.status === "no_invoice") {
    query = query.not("do_no", "is", null).is("invoice_no", null);
  }

  // Kolom spb_cabang_id datang dari migration 20261001100000; filter ini cuma
  // dipasang kalau user memilih lokasi, jadi report tetap jalan sebelum
  // migration-nya dijalankan.
  if (params?.cabangIds?.length) {
    query = query.in("spb_cabang_id", params.cabangIds);
  }

  const filters = params?.filters;
  if (filters) {
    for (const column of SPB_REPORT_TEXT_FILTER_COLUMNS) {
      const value = filters.text?.[column]?.trim();
      if (value) query = query.ilike(column, `%${escapeIlike(value)}%`);
    }
    for (const column of SPB_REPORT_DATE_FILTER_COLUMNS) {
      const range = filters.dates?.[column];
      if (range?.from) query = query.gte(column, range.from);
      if (range?.to) query = query.lt(column, range.to);
    }
    for (const column of SPB_REPORT_NUMBER_FILTER_COLUMNS) {
      const range = filters.numbers?.[column];
      if (typeof range?.min === "number" && Number.isFinite(range.min)) {
        query = query.gte(column, range.min);
      }
      if (typeof range?.max === "number" && Number.isFinite(range.max)) {
        query = query.lte(column, range.max);
      }
    }
    // Status payment cuma bermakna untuk baris yang sudah punya invoice.
    if (filters.paymentStatus === "paid" || filters.paymentStatus === "unpaid") {
      query = query
        .not("invoice_no", "is", null)
        .eq("invoice_payment_status", filters.paymentStatus);
    }
    // Kolom status turunan dari migration 20261111100000; filter cuma
    // dipasang kalau dipilih user (report tetap jalan sebelum migration).
    if (isSpbBaseStatus(filters.baseStatus)) {
      query = query.eq("spb_base_status", filters.baseStatus);
    }
    if (isSpbCompletingStatus(filters.completingStatus)) {
      query = query.eq("spb_completing_status", filters.completingStatus);
    }
  }

  const { data, error, count } = await query.range(from, from + limit - 1);
  if (error) return { data: [], count: 0, error: error.message };

  return { data: data || [], count: count || 0, error: null as string | null };
}

export async function updateSpbInvoicePaymentStatus(
  invoiceId: number,
  paymentStatus: "paid" | "unpaid",
) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Tidak terautentikasi." };

  const { data: roleRows, error: roleError } = await supabase
    .from("user_roles")
    .select("roles(name)")
    .eq("user_id", user.id);
  if (roleError) return { error: roleError.message };

  const roleNames = (roleRows || [])
    .map((r: any) => r.roles?.name)
    .filter(Boolean) as string[];
  const allowed = roleNames.some((r) => ["finance", "moderator"].includes(r));
  if (!allowed) {
    return {
      error: "Akses ditolak. Hanya role Finance/Moderator yang bisa mengubah Status Payment.",
    };
  }

  const { error } = await supabase
    .from("spb_invoice")
    .update({ payment_status: paymentStatus })
    .eq("id", invoiceId);

  if (error) return { error: error.message };

  revalidatePath("/spb/report");
  return { error: null as string | null };
}

/**
 * Opsi SPB untuk modal Buat SPB-PO. `search` mencocokkan No SPB / No WO /
 * Kode Unit; `spb_nos` = daftar No SPB persis (fitur tempel banyak).
 * po_nos = No PO yang sudah terpasang, supaya user tidak dobel input.
 */
export async function getSpbOptionsForPo(params?: {
  search?: string;
  spb_nos?: string[];
  limit?: number;
}) {
  const supabase = await createClient();
  const limit = params?.spb_nos?.length || params?.limit || 15;

  let query = supabase
    .from("spb")
    .select(
      "id, spb_no, spb_status, spb_tanggal, spb_gudang, spb_kode_unit, spb_po(po_no)",
    )
    .eq("spb_is_deleted", false)
    .in("spb_status", ["DONE QUOT", "PO_ATTACH", "DO_ATTACH"])
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit);

  if (params?.spb_nos?.length) {
    query = query.in("spb_no", params.spb_nos);
  } else if (params?.search) {
    const s = params.search.replace(/[,()"]/g, " ").trim();
    if (s) {
      query = query.or(
        `spb_no.ilike.${orIlikePattern(s)},spb_no_wo.ilike.${orIlikePattern(s)},spb_kode_unit.ilike.${orIlikePattern(s)}`,
      );
    }
  }

  const { data, error } = await query;

  if (error) return { data: [], error: error.message };
  return {
    data: (data || []).map(({ spb_po, ...spb }: any) => ({
      ...spb,
      po_nos: (spb_po || []).map((p: any) => p.po_no as string),
    })),
  };
}

/** Item beberapa SPB sekaligus + No PO yang sudah memuat item tsb. */
export async function getSpbDetailsForPo(spbIds: number[]) {
  if (!spbIds.length) return { data: [] };
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("spb_details")
    .select(
      "id, spb_id, dtl_spb_part_number, dtl_spb_part_name, dtl_spb_qty, dtl_spb_part_satuan, spb_po_details(spb_po:spb_po_id(po_no))",
    )
    .in("spb_id", spbIds)
    .order("id");

  if (error) return { data: [], error: error.message };
  return {
    data: (data || []).map(({ spb_po_details, ...d }: any) => ({
      ...d,
      po_nos: (spb_po_details || [])
        .map((p: any) => p.spb_po?.po_no as string)
        .filter(Boolean),
    })),
  };
}

export async function getSpbPoOptionsForDo(params?: {
  search?: string;
  limit?: number;
}) {
  const supabase = await createClient();
  const limit = params?.limit ?? 15;

  let query = supabase
    .from("spb_po")
    .select("id, po_no, spb:spb_id(spb_no)")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit);

  if (params?.search) {
    query = query.ilike("po_no", `%${params.search}%`);
  }

  const { data, error } = await query;

  if (error) return { data: [], error: error.message };
  return { data: data || [] };
}

export async function getSpbPoDetailsByPoId(spbPoId: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("spb_po_details")
    .select("*, spb_detail:spb_dtl_id(*)")
    .eq("spb_po_id", spbPoId)
    .order("id");

  if (error) return { data: [], error: error.message };
  return { data: data || [] };
}

export async function getSpbDoOptionsForInvoice(params?: {
  search?: string;
  limit?: number;
}) {
  const supabase = await createClient();
  const limit = params?.limit ?? 15;

  let query = supabase
    .from("spb_do")
    .select("id, do_no, po:spb_po_id(po_no, spb:spb_id(spb_no))")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit);

  if (params?.search) {
    query = query.ilike("do_no", `%${params.search}%`);
  }

  const { data, error } = await query;

  if (error) return { data: [], error: error.message };
  return { data: data || [] };
}

export async function getSpbDoDetailsByDoId(spbDoId: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("spb_do_details")
    .select("*, po_detail:spb_po_dtl_id(*, spb_detail:spb_dtl_id(*))")
    .eq("spb_do_id", spbDoId)
    .order("id");

  if (error) return { data: [], error: error.message };
  return { data: data || [] };
}

export async function getSpbOptionsForReturn(params?: {
  search?: string;
  limit?: number;
}) {
  const supabase = await createClient();
  const limit = params?.limit ?? 15;

  let query = supabase
    .from("spb")
    .select("id, spb_no, spb_status")
    .eq("spb_is_deleted", false)
    // SPB yang dibatalkan stoknya sudah dikembalikan semua.
    .neq("spb_status", "CANCELLED")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit);

  if (params?.search) {
    query = query.ilike("spb_no", `%${params.search}%`);
  }

  const { data, error } = await query;

  if (error) return { data: [], error: error.message };
  return { data: data || [] };
}

export async function getSpbReturnableDetails(spbId: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("spb_details")
    .select(
      "id, part_id, dtl_spb_part_number, dtl_spb_part_name, dtl_spb_part_satuan, dtl_spb_qty, dtl_spb_qty_returned",
    )
    .eq("spb_id", spbId)
    .order("id");

  if (error) return { data: [], error: error.message };
  return { data: data || [] };
}

export async function nowIso() {
  return toISODate(new Date());
}

// ---------------------------------------------------------------------------
// Dashboard SPB (/spb/dashboard) -- RPC dari migration 20261109100000.
// `dateTo` eksklusif (ISO awal hari SETELAH tanggal akhir yang dipilih).
// ---------------------------------------------------------------------------

export type SpbDashboardFilters = {
  cabangIds?: number[];
  dateFrom?: string;
  dateTo?: string;
  noWo?: string;
};

type ApprovalCounts = { total: number; open: number; completed: number; rejected: number };

export type SpbDashboardSummary = {
  spb_total: number;
  by_status: { status: string; count: number }[];
  progress: {
    belum_po: number;
    po_belum_do: number;
    do_belum_invoice: number;
    sudah_invoice: number;
    cancelled: number;
  };
  po_total: number;
  do_total: number;
  invoice: ApprovalCounts & { paid: number; unpaid: number };
  return: ApprovalCounts;
  items: {
    total: number;
    qty_total: number;
    qty_po: number;
    qty_belum_po: number;
    item_belum_po: number;
  };
};

export type SpbWoItemRow = {
  spb_id: number;
  spb_no: string;
  spb_no_wo: string | null;
  spb_tanggal: string | null;
  spb_status: string | null;
  spb_kode_unit: string | null;
  nama_cabang: string | null;
  spb_dtl_id: number;
  part_number: string;
  part_name: string;
  satuan: string;
  qty: number;
  qty_returned: number;
  qty_po: number;
  qty_belum_po: number;
  po_nos: string | null;
  do_nos: string | null;
  invoice_nos: string | null;
};

function dashboardRpcArgs(filters?: SpbDashboardFilters) {
  return {
    p_cabang_ids: filters?.cabangIds?.length ? filters.cabangIds : null,
    p_date_from: filters?.dateFrom || null,
    p_date_to: filters?.dateTo || null,
  };
}

export async function getSpbDashboardSummary(filters?: SpbDashboardFilters) {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("get_spb_dashboard_summary", {
    ...dashboardRpcArgs(filters),
    p_no_wo: filters?.noWo?.trim() || null,
  });
  if (error) return { data: null, error: error.message };
  return { data: data as SpbDashboardSummary, error: null as string | null };
}

export type SpbStatusSummary = {
  base: { lengkap: number; belum_lengkap: number };
  /** Jumlah SPB (non-cancelled) per field Base Status yang masih kosong. */
  missing: Record<string, number>;
  completing: {
    quotation: number;
    po_customer: number;
    delivered: number;
    invoiced: number;
    paid: number;
    cancelled: number;
  };
};

/** Ringkasan Base Status & Completing Status (migration 20261111100000). */
export async function getSpbStatusSummary(filters?: SpbDashboardFilters) {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("get_spb_status_summary", {
    ...dashboardRpcArgs(filters),
    p_no_wo: filters?.noWo?.trim() || null,
  });
  if (error) return { data: null, error: error.message };
  return { data: data as SpbStatusSummary, error: null as string | null };
}

export async function getSpbWoItems(filters: SpbDashboardFilters) {
  const noWo = filters.noWo?.trim();
  if (!noWo) return { data: [] as SpbWoItemRow[], error: null as string | null };

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("get_spb_wo_items", {
    ...dashboardRpcArgs(filters),
    p_no_wo: noWo,
  });
  if (error) return { data: [] as SpbWoItemRow[], error: error.message };
  return { data: (data || []) as SpbWoItemRow[], error: null as string | null };
}

/** Saran nomor WO (distinct) untuk input filter di Dashboard SPB. */
export async function searchSpbWoNumbers(search: string) {
  const term = search.trim();
  const supabase = await createClient();
  let query = supabase
    .from("spb")
    .select("spb_no_wo")
    .eq("spb_is_deleted", false)
    .not("spb_no_wo", "is", null)
    .neq("spb_no_wo", "")
    .order("spb_tanggal", { ascending: false })
    .limit(200);
  if (term) query = query.ilike("spb_no_wo", `%${escapeIlike(term)}%`);

  const { data, error } = await query;
  if (error) return { data: [] as string[], error: error.message };

  const seen = new Set<string>();
  const result: string[] = [];
  for (const row of data || []) {
    const wo = String(row.spb_no_wo || "").trim();
    const key = wo.toLowerCase();
    if (!wo || seen.has(key)) continue;
    seen.add(key);
    result.push(wo);
    if (result.length >= 20) break;
  }
  return { data: result, error: null as string | null };
}
