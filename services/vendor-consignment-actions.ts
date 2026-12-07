"use server";

import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { notifyApprovers } from "@/services/notification-actions";
import { computeMrItemsOutstandingForTransfer } from "@/lib/mr-fulfillment";
import { fetchPrItemConvertedQty, isPrItemRejected } from "@/lib/pr-po-coverage";
import {
  ALASAN_TIDAK_SESUAI,
  allocateFifoPrItems,
  applyConsignmentChanges,
  changeConsignmentStock,
  computeReturState,
  fetchConsignmentNet,
  fetchConsignmentStockMap,
  fetchPrItemGrSummary,
  fetchRekonsilQtyByPart,
  fetchReturLinks,
  needsPhysicalReturn,
  syncReturStatus,
} from "@/lib/vendor-consignment";
import {
  CONSIGNMENT_MANAGER_ROLES,
  isConsignmentManager,
} from "@/lib/vendor-consignment-roles";
import { applyPrCompletionStatus, applyPrConversionStatus } from "@/lib/procurement-status";

// ============================================================
// KONSINYASI VENDOR (AC Part) -- supplier menitipkan barang di gudang GMI.
// Acuan: 3 flowchart user di folder "Vendor Cons/".
//
//   PR Konsinyasi (prs.pr_jenis='konsinyasi', tanpa MR, di-share ke supplier)
//   -> GR Konsinyasi di WH HO/Branch (barang sesuai masuk stok konsinyasi,
//      sisanya komplain & retur)
//   -> Item Transfer mode konsinyasi ke site (services/item-transfer-actions)
//   -> SPB mode konsinyasi, barang keluar ke customer (lib/spb-posting)
//   -> Rekonsil Site per periode + BAST
//   -> PO Rekonsil ke vendor, FIFO dari item PR Konsinyasi
//      (createPurchaseOrder po_jenis 'konsinyasi')
//   -> invoice & payment (dicatat di rekonsil).
//
// GR & Rekonsil tanpa approval digital (konsisten dengan IK/Penerimaan
// Konsinyasi customer); BAST ditandatangani fisik setelah dicetak.
// ============================================================

async function getRoleNames(supabase: any, userId: string): Promise<string[]> {
  const { data } = await supabase
    .from("user_roles")
    .select("roles(name)")
    .eq("user_id", userId);
  return (data || [])
    .map((row: any) => row?.roles?.name)
    .filter((name: string | undefined): name is string => Boolean(name));
}

async function requireUser() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return { supabase, user };
}

function rel(row: any, key: string) {
  const v = row?.[key];
  return Array.isArray(v) ? v[0] : v;
}

function isPositiveInt(n: unknown) {
  return Number.isInteger(Number(n)) && Number(n) > 0;
}

function revalidateConsignment() {
  revalidatePath("/vendor-consignment/pr");
  revalidatePath("/vendor-consignment/gr");
  revalidatePath("/vendor-consignment/retur");
  revalidatePath("/vendor-consignment/stock");
  revalidatePath("/vendor-consignment/rekonsil");
}

/** Catat edit/aksi dokumen konsinyasi vendor (gagal log tidak menggagalkan aksi). */
async function writeLog(
  supabase: any,
  user: { id: string; email?: string | null },
  log: { doc_type: "gr" | "retur" | "rekonsil" | "stock"; doc_id: number; doc_kode?: string | null; action: string; summary: string; changes?: any },
) {
  try {
    const { data: me } = await supabase.from("profiles").select("nama").eq("id", user.id).maybeSingle();
    await supabase.from("vendor_consignment_logs").insert({
      ...log,
      doc_kode: log.doc_kode ?? null,
      changes: log.changes ?? null,
      user_id: user.id,
      user_nama: me?.nama || user.email || null,
    });
  } catch (e) {
    console.error("vendor_consignment_logs", e);
  }
}

export async function getConsignmentLogs(docType: "gr" | "retur" | "rekonsil" | "stock", docId: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("vendor_consignment_logs")
    .select("id, action, user_nama, summary, changes, created_at")
    .eq("doc_type", docType)
    .eq("doc_id", docId)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) return { data: [], error: error.message };
  return { data: data || [], error: null as string | null };
}

// ============================================================
// PR KONSINYASI
// ============================================================

export async function createConsignmentPr(data: {
  pr_kode: string;
  pr_tanggal: string;
  cabang_id: number;
  vendor_id: number;
  approvals?: any[];
  items: { part_id: number; qty: number }[];
}) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Tidak terautentikasi." };

  const prKode = data.pr_kode?.trim();
  if (!prKode) return { error: "Kode PR wajib diisi manual." };
  if (!data.cabang_id) return { error: "Gudang penerima wajib dipilih." };
  if (!data.vendor_id) return { error: "Vendor (supplier) wajib dipilih." };
  if (!data.items || data.items.length === 0) return { error: "Daftar item tidak boleh kosong." };
  if (data.items.some((i) => !isPositiveInt(i.qty)))
    return { error: "Qty item harus bilangan bulat lebih dari 0." };
  if (new Set(data.items.map((i) => i.part_id)).size !== data.items.length)
    return { error: "Part yang sama tidak boleh muncul dua kali." };

  const { data: existingPr } = await supabase
    .from("prs")
    .select("id")
    .eq("pr_kode", prKode)
    .maybeSingle();
  if (existingPr) return { error: "Kode PR sudah digunakan. Gunakan kode lain." };

  // Data part diambil dari master barang, bukan payload.
  const { data: parts } = await supabase
    .from("barang")
    .select("id, part_number, part_name, part_satuan")
    .is("deleted_at", null)
    .in(
      "id",
      data.items.map((i) => i.part_id),
    );
  const partById = new Map((parts || []).map((p: any) => [p.id, p]));
  if (data.items.some((i) => !partById.has(i.part_id)))
    return { error: "Ada barang yang tidak ditemukan di master barang." };

  const approvals = data.approvals ?? [];
  const { data: pr, error: prError } = await supabase
    .from("prs")
    .insert([
      {
        pr_kode: prKode,
        pr_jenis: "konsinyasi",
        pr_vendor_id: data.vendor_id,
        mr_id: null,
        cabang_id: data.cabang_id,
        pr_pic_id: user.id,
        pr_tanggal: data.pr_tanggal,
        pr_status:
          approvals.length === 0 || approvals.every((a: any) => a.status !== "pending")
            ? "approved"
            : "open",
        approvals,
      },
    ])
    .select()
    .single();
  if (prError) return { error: prError.message };

  const { error: itemsError } = await supabase.from("pr_items").insert(
    data.items.map((i) => {
      const p: any = partById.get(i.part_id);
      return {
        pr_id: pr.id,
        mr_id: null,
        mr_item_id: null,
        part_id: p.id,
        part_number: p.part_number,
        part_name: p.part_name,
        satuan: p.part_satuan,
        qty: Number(i.qty),
      };
    }),
  );
  if (itemsError) {
    await supabase.from("prs").delete().eq("id", pr.id);
    return { error: itemsError.message };
  }

  if (approvals.length > 0) {
    notifyApprovers(approvals, "PR", pr.id, pr.pr_kode, `/pr/${pr.id}`).catch(console.error);
  }

  revalidatePath("/pr");
  revalidateConsignment();
  return { success: true, data: pr };
}

/**
 * Progres item PR Konsinyasi: sudah diterima lewat GR (qty_terima), retur
 * yang masih menunggu kirim ulang (dikunci dari sisa), dan sudah ter-PO
 * (PO Rekonsil). Dipakai list PR Konsinyasi & form GR.
 */
async function buildPrItemProgress(supabase: any, prItems: any[]) {
  const ids = prItems.map((i) => i.id);
  const [{ summary, items: grItems, links }, poMap] = await Promise.all([
    fetchPrItemGrSummary(supabase, ids),
    fetchPrItemConvertedQty(supabase, ids),
  ]);
  // Retur yang masih menunggu kirim ulang, per item PR (untuk GR kirim ulang).
  const openRetur = new Map<number, any[]>();
  for (const g of grItems) {
    const st = computeReturState(g, links);
    if (st.qty_outstanding <= 0) continue;
    const gr = Array.isArray(g.vendor_consignment_gr) ? g.vendor_consignment_gr[0] : g.vendor_consignment_gr;
    const list = openRetur.get(g.pr_item_id) || [];
    list.push({
      gr_item_id: g.id,
      gr_kode: gr?.gr_kode ?? null,
      gr_tanggal: gr?.gr_tanggal ?? null,
      alasan: g.alasan_tidak_sesuai,
      catatan: g.catatan_komplain,
      qty_outstanding: st.qty_outstanding,
    });
    openRetur.set(g.pr_item_id, list);
  }
  return prItems.map((i) => {
    const qty = Number(i.qty) || 0;
    const s = summary.get(i.id) || { qty_gr: 0, qty_retur: 0 };
    return {
      ...i,
      rejected: isPrItemRejected(i),
      qty_gr: s.qty_gr,
      qty_retur: s.qty_retur,
      qty_po: poMap.get(i.id) || 0,
      sisa_gr: isPrItemRejected(i) ? 0 : Math.max(0, qty - s.qty_gr - s.qty_retur),
      open_retur: openRetur.get(i.id) || [],
    };
  });
}

export async function getConsignmentPrList() {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("prs")
    .select(
      "id, pr_kode, pr_tanggal, pr_status, pr_convert_status, cabang_id, pr_vendor_id, created_at, cabang(nama_cabang), vendors:pr_vendor_id(vendor_name, vendor_no), profiles(nama), pr_items(id, part_id, part_number, part_name, satuan, qty, status)",
    )
    .eq("pr_jenis", "konsinyasi")
    .order("pr_tanggal", { ascending: false })
    .order("id", { ascending: false })
    .limit(500);
  if (error) return { data: [], error: error.message };

  const allItems = (data || []).flatMap((pr: any) => pr.pr_items || []);
  const progress = await buildPrItemProgress(supabase, allItems);
  const byId = new Map(progress.map((p) => [p.id, p]));
  const rows = (data || []).map((pr: any) => {
    const items = (pr.pr_items || []).map((i: any) => byId.get(i.id));
    const active = items.filter((i: any) => !i.rejected);
    const sum = (k: string) => active.reduce((acc: number, i: any) => acc + (Number(i[k]) || 0), 0);
    return {
      ...pr,
      pr_items: items,
      total_qty: sum("qty"),
      total_gr: sum("qty_gr"),
      total_po: sum("qty_po"),
    };
  });
  return { data: rows, error: null as string | null };
}

/**
 * Hapus PR Konsinyasi (moderator/admin/PPIC) -- jaring pengaman salah input.
 * Ditolak kalau PR sudah dipakai dokumen lain: GR Konsinyasi atau PO
 * (langsung lewat pos.pr_id, po_items.pr_item_id, atau link PO-PR).
 * Hapus GR / PO-nya dulu kalau memang mau dihapus.
 */
export async function deleteConsignmentPr(prId: number) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const roles = await getRoleNames(supabase, user.id);
  if (!isConsignmentManager(roles))
    return { error: "Hanya moderator/admin/PPIC yang dapat menghapus PR Konsinyasi." };

  const { data: pr } = await supabase
    .from("prs")
    .select("id, pr_kode, pr_jenis, pr_items(id)")
    .eq("id", prId)
    .maybeSingle();
  if (!pr || pr.pr_jenis !== "konsinyasi") return { error: "PR Konsinyasi tidak ditemukan." };
  const itemIds = (pr.pr_items || []).map((i: any) => i.id);

  const count = async (q: any) => {
    const { count: n, error } = await q;
    if (error) throw new Error(error.message);
    return n || 0;
  };
  try {
    const head = { count: "exact" as const, head: true };
    const [grCount, poCount, poItemCount, linkCount] = await Promise.all([
      count(supabase.from("vendor_consignment_gr").select("id", head).eq("pr_id", pr.id)),
      count(supabase.from("pos").select("id", head).eq("pr_id", pr.id)),
      itemIds.length
        ? count(supabase.from("po_items").select("id", head).in("pr_item_id", itemIds))
        : 0,
      itemIds.length
        ? count(supabase.from("po_item_pr_links").select("id", head).in("pr_item_id", itemIds))
        : 0,
    ]);
    if (grCount > 0)
      return { error: `PR ${pr.pr_kode} sudah punya ${grCount} GR Konsinyasi. Hapus GR-nya dulu.` };
    if (poCount + poItemCount + linkCount > 0)
      return { error: `PR ${pr.pr_kode} sudah dipakai di PO (Rekonsil). Hapus PO-nya dulu.` };
  } catch (e: any) {
    return { error: e?.message || "Gagal memeriksa pemakaian PR." };
  }

  // pr_items ikut terhapus (ON DELETE CASCADE).
  const { data, error } = await supabase
    .from("prs")
    .delete()
    .eq("id", pr.id)
    .eq("pr_jenis", "konsinyasi")
    .select("id");
  if (error) return { error: error.message };
  if (!data || data.length === 0) return { error: "PR tidak ditemukan atau sudah dihapus." };

  revalidatePath("/pr");
  revalidateConsignment();
  return { success: true };
}

/** Detail satu PR Konsinyasi + progres GR/PO per item (untuk halaman edit). */
export async function getConsignmentPrDetail(prId: number) {
  const supabase = await createClient();
  const { data: pr, error } = await supabase
    .from("prs")
    .select(
      "id, pr_kode, pr_tanggal, pr_status, pr_jenis, cabang_id, pr_vendor_id, approvals, cabang(nama_cabang), vendors:pr_vendor_id(id, vendor_name, vendor_no), profiles(nama), pr_items(id, part_id, part_number, part_name, satuan, qty, status)",
    )
    .eq("id", prId)
    .maybeSingle();
  if (error) return { data: null, error: error.message };
  if (!pr || pr.pr_jenis !== "konsinyasi") return { data: null, error: "PR Konsinyasi tidak ditemukan." };

  const items = await buildPrItemProgress(
    supabase,
    [...(pr.pr_items || [])].sort((a: any, b: any) => a.id - b.id),
  );
  const { count: grCount } = await supabase
    .from("vendor_consignment_gr")
    .select("id", { count: "exact", head: true })
    .eq("pr_id", pr.id);
  return {
    data: {
      ...pr,
      pr_items: items,
      gr_count: grCount || 0,
      has_po: items.some((i: any) => i.qty_po > 0),
    },
    error: null as string | null,
  };
}

export type ConsignmentPrEditInput = {
  pr_kode: string;
  pr_tanggal: string;
  cabang_id: number;
  vendor_id: number;
  /** Item lama (pakai id) & item baru (tanpa id). Item lama yang tidak ada di sini dihapus. */
  items: { id?: number; part_id: number; qty: number }[];
};

/**
 * Edit PR Konsinyasi (moderator/admin/PPIC). Aturan agar tidak merusak data
 * turunan:
 *  - gudang & vendor terkunci begitu sudah ada GR (stok konsinyasi sudah
 *    tercatat per vendor+gudang) atau sudah ter-PO;
 *  - qty item tidak boleh di bawah qty yang sudah diterima (GR) / ter-PO;
 *  - item yang sudah punya GR/PO tidak bisa dihapus.
 * Jalur approval tidak diubah di sini (pakai Moderator Edit di /pr/[id]).
 */
export async function updateConsignmentPr(prId: number, data: ConsignmentPrEditInput) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const roles = await getRoleNames(supabase, user.id);
  if (!isConsignmentManager(roles))
    return { error: "Hanya moderator/admin/PPIC yang dapat mengedit PR Konsinyasi." };

  const prKode = data.pr_kode?.trim();
  if (!prKode) return { error: "Kode PR wajib diisi." };
  if (!data.pr_tanggal) return { error: "Tanggal PR wajib diisi." };
  if (!data.cabang_id) return { error: "Gudang penerima wajib dipilih." };
  if (!data.vendor_id) return { error: "Vendor (supplier) wajib dipilih." };
  const items = data.items || [];
  if (items.length === 0) return { error: "Daftar item tidak boleh kosong." };
  if (items.some((i) => !isPositiveInt(i.qty)))
    return { error: "Qty item harus bilangan bulat lebih dari 0." };
  if (new Set(items.map((i) => i.part_id)).size !== items.length)
    return { error: "Part yang sama tidak boleh muncul dua kali." };

  const { data: current, error: curErr } = await getConsignmentPrDetail(prId);
  if (curErr || !current) return { error: curErr || "PR Konsinyasi tidak ditemukan." };
  const oldItems: any[] = current.pr_items;
  const oldById = new Map(oldItems.map((i) => [i.id, i]));

  if (prKode !== current.pr_kode) {
    const { data: dup } = await supabase
      .from("prs")
      .select("id")
      .eq("pr_kode", prKode)
      .neq("id", prId)
      .maybeSingle();
    if (dup) return { error: "Kode PR sudah digunakan. Gunakan kode lain." };
  }

  const locked = current.gr_count > 0 || current.has_po;
  if (locked && Number(data.cabang_id) !== current.cabang_id)
    return { error: "Gudang tidak bisa diubah: PR ini sudah punya GR / PO." };
  if (locked && Number(data.vendor_id) !== current.pr_vendor_id)
    return { error: "Vendor tidak bisa diubah: PR ini sudah punya GR / PO." };

  // Item lama: validasi qty minimum & part tidak boleh diganti.
  const keptIds = new Set<number>();
  const updates: { id: number; qty: number }[] = [];
  for (const i of items.filter((x) => x.id)) {
    const old = oldById.get(i.id!);
    if (!old) return { error: "Ada item yang bukan bagian dari PR ini." };
    if (old.part_id !== i.part_id) return { error: `${old.part_number}: part item lama tidak bisa diganti.` };
    keptIds.add(old.id);
    const minQty = Math.max(old.qty_gr + old.qty_retur, old.qty_po);
    if (Number(i.qty) < minQty)
      return {
        error: `${old.part_number}: qty minimal ${minQty} (sudah diterima ${old.qty_gr}, menunggu kirim ulang ${old.qty_retur}, ter-PO ${old.qty_po}).`,
      };
    if (Number(i.qty) !== Number(old.qty)) updates.push({ id: old.id, qty: Number(i.qty) });
  }
  const removed = oldItems.filter((o) => !keptIds.has(o.id));
  for (const o of removed) {
    if (o.qty_gr > 0 || o.qty_po > 0)
      return { error: `${o.part_number}: tidak bisa dihapus, sudah ada GR / PO.` };
  }
  const { count: grItemCount } = removed.length
    ? await supabase
        .from("vendor_consignment_gr_items")
        .select("id", { count: "exact", head: true })
        .in("pr_item_id", removed.map((o) => o.id))
    : { count: 0 };
  if ((grItemCount || 0) > 0)
    return { error: "Ada item yang mau dihapus tapi sudah tercatat di GR (termasuk qty 0/komplain)." };

  // Item baru: data part dari master barang.
  const added = items.filter((x) => !x.id);
  let addedRows: any[] = [];
  if (added.length) {
    const { data: parts } = await supabase
      .from("barang")
      .select("id, part_number, part_name, part_satuan")
      .is("deleted_at", null)
      .in("id", added.map((i) => i.part_id));
    const partById = new Map((parts || []).map((p: any) => [p.id, p]));
    if (added.some((i) => !partById.has(i.part_id)))
      return { error: "Ada barang yang tidak ditemukan di master barang." };
    addedRows = added.map((i) => {
      const p: any = partById.get(i.part_id);
      return {
        pr_id: prId,
        mr_id: null,
        mr_item_id: null,
        part_id: p.id,
        part_number: p.part_number,
        part_name: p.part_name,
        satuan: p.part_satuan,
        qty: Number(i.qty),
      };
    });
  }

  // Simpan.
  const { error: headErr } = await supabase
    .from("prs")
    .update({
      pr_kode: prKode,
      pr_tanggal: data.pr_tanggal,
      cabang_id: Number(data.cabang_id),
      pr_vendor_id: Number(data.vendor_id),
    })
    .eq("id", prId);
  if (headErr) return { error: headErr.message };

  for (const u of updates) {
    const { error } = await supabase.from("pr_items").update({ qty: u.qty }).eq("id", u.id);
    if (error) return { error: error.message };
  }
  if (removed.length) {
    const { error } = await supabase.from("pr_items").delete().in("id", removed.map((o) => o.id));
    if (error) return { error: error.message };
  }
  if (addedRows.length) {
    const { error } = await supabase.from("pr_items").insert(addedRows);
    if (error) return { error: error.message };
  }

  // Progres PO & status completed bisa berubah karena qty/item berubah.
  await applyPrConversionStatus(supabase, prId);
  if (["approved", "completed"].includes(current.pr_status)) await applyPrCompletionStatus(supabase, prId);

  // Audit log (tampil di Riwayat Edit halaman PR).
  const changes: string[] = [];
  if (prKode !== current.pr_kode) changes.push(`kode ${current.pr_kode} → ${prKode}`);
  if (data.pr_tanggal !== String(current.pr_tanggal).slice(0, 10)) changes.push("tanggal");
  if (Number(data.cabang_id) !== current.cabang_id) changes.push("gudang");
  if (Number(data.vendor_id) !== current.pr_vendor_id) changes.push("vendor");
  if (updates.length) changes.push(`${updates.length} qty item diubah`);
  if (addedRows.length) changes.push(`${addedRows.length} item ditambah`);
  if (removed.length) changes.push(`${removed.length} item dihapus`);
  if (changes.length) {
    const { data: me } = await supabase.from("profiles").select("nama").eq("id", user.id).maybeSingle();
    await supabase.from("moderator_edit_logs").insert({
      doc_type: "pr",
      doc_id: prId,
      user_id: user.id,
      user_nama: me?.nama || user.email,
      summary: `Edit PR Konsinyasi: ${changes.join(", ")}.`,
      changes: {
        before: {
          pr_kode: current.pr_kode,
          pr_tanggal: current.pr_tanggal,
          cabang_id: current.cabang_id,
          pr_vendor_id: current.pr_vendor_id,
          items: oldItems.map((o) => ({ id: o.id, part_number: o.part_number, qty: o.qty })),
        },
        after: {
          pr_kode: prKode,
          pr_tanggal: data.pr_tanggal,
          cabang_id: Number(data.cabang_id),
          pr_vendor_id: Number(data.vendor_id),
          updated: updates,
          added: addedRows.map((r) => ({ part_number: r.part_number, qty: r.qty })),
          removed: removed.map((o) => o.part_number),
        },
      },
    });
  }

  revalidatePath("/pr");
  revalidatePath(`/pr/${prId}`);
  revalidateConsignment();
  return { success: true };
}

/** PR Konsinyasi approved yang masih punya sisa belum diterima / retur menunggu kirim ulang (untuk GR). */
export async function getConsignmentPrOptionsForGr() {
  const { data, error } = await getConsignmentPrList();
  if (error) return { data: [], error };
  return {
    data: data.filter(
      (pr: any) =>
        ["approved", "completed"].includes(pr.pr_status) &&
        (pr.pr_items || []).some((i: any) => i.sisa_gr > 0 || i.open_retur.length > 0),
    ),
    error: null as string | null,
  };
}

// ============================================================
// GR KONSINYASI
//
// Per item: qty_kirim (sesuai surat jalan) = qty_terima (sesuai, masuk stok
// konsinyasi) + qty tidak sesuai (retur). Qty retur dilacak sampai tuntas
// (lib/vendor-consignment.ts -> computeReturState):
//   - Surat Retur  : serah fisik barang tidak sesuai ke supplier;
//   - Kirim ulang  : GR baru yang item-nya menunjuk item retur asal
//                    (retur_of_item_id); selama menunggu, qty retur DIKUNCI
//                    dari sisa PR sehingga hanya bisa diterima lewat sini;
//   - Ditutup      : vendor tidak kirim ulang, qty kembali jadi sisa PR.
// ============================================================

export type ConsignmentGrItemInput = {
  pr_item_id: number;
  /** Diisi kalau baris ini kiriman ulang untuk item retur GR sebelumnya. */
  retur_of_item_id?: number | null;
  qty_kirim: number;
  qty_terima: number;
  status: "sesuai" | "komplain";
  alasan_tidak_sesuai?: string | null;
  catatan_komplain?: string;
};

/** Validasi + normalisasi satu baris GR (dipakai buat & edit). */
type GrItemLike = {
  qty_kirim: number;
  qty_terima: number;
  status?: string;
  alasan_tidak_sesuai?: string | null;
  catatan_komplain?: string | null;
};
function normalizeGrItem(i: GrItemLike, label: string): string | null {
  if (!isPositiveInt(i.qty_kirim) || !Number.isInteger(Number(i.qty_terima)) || Number(i.qty_terima) < 0)
    return `${label}: qty kirim harus bilangan bulat > 0 dan qty sesuai bilangan bulat >= 0.`;
  if (Number(i.qty_terima) > Number(i.qty_kirim)) return `${label}: qty sesuai tidak boleh melebihi qty kirim.`;
  const tidakSesuai = Number(i.qty_kirim) - Number(i.qty_terima);
  if (tidakSesuai > 0) {
    i.status = "komplain";
    if (!i.alasan_tidak_sesuai || !(ALASAN_TIDAK_SESUAI as readonly string[]).includes(i.alasan_tidak_sesuai))
      return `${label}: pilih alasan barang tidak sesuai (rusak / salah part / kurang / lainnya).`;
  } else {
    i.alasan_tidak_sesuai = null;
  }
  if (i.status === "komplain" && !i.catatan_komplain?.trim())
    return `${label}: catatan wajib diisi untuk barang yang tidak sesuai.`;
  if (i.status !== "komplain") i.status = "sesuai";
  return null;
}

/** qty_gr + qty_retur per item PR tidak boleh melebihi qty PR. */
function checkPrCapacity(
  prItemById: Map<number, any>,
  summary: Map<number, { qty_gr: number; qty_retur: number }>,
): string | null {
  for (const [id, pri] of prItemById) {
    const s = summary.get(id);
    if (!s) continue;
    if (s.qty_gr + s.qty_retur > Number(pri.qty))
      return `${pri.part_number}: diterima ${s.qty_gr} + menunggu kirim ulang ${s.qty_retur} melebihi qty PR ${pri.qty}.`;
  }
  return null;
}

/** Sisa retur mentah (boleh negatif = kirim ulang melebihi retur). */
function rawReturLeft(item: any, children: { qty_kirim: number }[]) {
  return (
    (Number(item.qty_kirim) || 0) -
    (Number(item.qty_terima) || 0) -
    (Number(item.qty_ditutup) || 0) -
    children.reduce((a, c) => a + c.qty_kirim, 0)
  );
}

export async function createConsignmentGr(data: {
  gr_tanggal: string;
  pr_id: number;
  no_surat_jalan: string;
  catatan?: string;
  items: ConsignmentGrItemInput[];
}) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Tidak terautentikasi." };

  const noSj = data.no_surat_jalan?.trim();
  if (!noSj) return { error: "No. surat jalan supplier wajib diisi." };
  const items = (data.items || []).filter((i) => Number(i.qty_kirim) > 0);
  if (items.length === 0) return { error: "Isi qty kirim minimal satu item." };
  for (const i of items) {
    const err = normalizeGrItem(i, "Item");
    if (err) return { error: err };
  }

  const { data: pr } = await supabase
    .from("prs")
    .select("id, pr_kode, pr_status, pr_jenis, pr_vendor_id, cabang_id")
    .eq("id", data.pr_id)
    .maybeSingle();
  if (!pr || pr.pr_jenis !== "konsinyasi") return { error: "PR Konsinyasi tidak ditemukan." };
  if (!["approved", "completed"].includes(pr.pr_status))
    return { error: `PR ${pr.pr_kode} belum approved (status: ${pr.pr_status}).` };

  const prItemIds = Array.from(new Set(items.map((i) => i.pr_item_id)));
  const { data: prItemRows } = await supabase
    .from("pr_items")
    .select("id, pr_id, part_id, part_number, part_name, satuan, qty, status")
    .in("id", prItemIds);
  const prItemById = new Map((prItemRows || []).map((r: any) => [r.id, r]));
  for (const i of items) {
    const pri: any = prItemById.get(i.pr_item_id);
    if (!pri || pri.pr_id !== pr.id) return { error: "Ada item yang bukan bagian dari PR ini." };
    if (isPrItemRejected(pri)) return { error: `${pri.part_number}: item ditolak approver PR.` };
  }

  // Cek sisa PR (baris biasa) & sisa retur (baris kirim ulang).
  const before = await fetchPrItemGrSummary(supabase, prItemIds);
  const grItemById = new Map(before.items.map((g: any) => [g.id, g]));
  const normalByPr = new Map<number, number>();
  const ulangByParent = new Map<number, number>();
  for (const i of items) {
    if (i.retur_of_item_id) {
      const parent: any = grItemById.get(i.retur_of_item_id);
      if (!parent || parent.pr_item_id !== i.pr_item_id)
        return { error: "Item retur yang dikirim ulang tidak cocok dengan item PR." };
      ulangByParent.set(parent.id, (ulangByParent.get(parent.id) || 0) + Number(i.qty_kirim));
    } else {
      normalByPr.set(i.pr_item_id, (normalByPr.get(i.pr_item_id) || 0) + Number(i.qty_kirim));
    }
  }
  for (const [prItemId, qty] of normalByPr) {
    const pri: any = prItemById.get(prItemId);
    const s = before.summary.get(prItemId) || { qty_gr: 0, qty_retur: 0 };
    const sisa = Number(pri.qty) - s.qty_gr - s.qty_retur;
    if (qty > sisa)
      return {
        error: `${pri.part_number}: sisa PR ${Math.max(0, sisa)}${s.qty_retur ? ` (${s.qty_retur} menunggu kirim ulang retur, terima lewat baris kirim ulang)` : ""}, dikirim ${qty}.`,
      };
  }
  for (const [parentId, qty] of ulangByParent) {
    const parent: any = grItemById.get(parentId);
    const st = computeReturState(parent, before.links);
    if (qty > st.qty_outstanding)
      return { error: `${parent.part_number}: sisa retur menunggu kirim ulang ${st.qty_outstanding}, dikirim ${qty}.` };
  }

  const { data: kode, error: kodeError } = await supabase.rpc("generate_vendor_consignment_gr_kode");
  if (kodeError || !kode) return { error: kodeError?.message || "Gagal membuat kode GR." };
  const grKode = kode as string;

  const { data: gr, error: grError } = await supabase
    .from("vendor_consignment_gr")
    .insert([
      {
        gr_kode: grKode,
        gr_tanggal: data.gr_tanggal,
        pr_id: pr.id,
        vendor_id: pr.pr_vendor_id,
        cabang_id: pr.cabang_id,
        no_surat_jalan: noSj,
        catatan: data.catatan?.trim() || null,
        created_by: user.id,
      },
    ])
    .select()
    .single();
  if (grError) return { error: grError.message };

  const removeGr = async () => {
    await supabase.from("vendor_consignment_gr").delete().eq("id", gr.id);
  };
  const { error: itemsError } = await supabase.from("vendor_consignment_gr_items").insert(
    items.map((i) => {
      const pri: any = prItemById.get(i.pr_item_id);
      const komplain = i.status === "komplain";
      return {
        gr_id: gr.id,
        pr_item_id: pri.id,
        retur_of_item_id: i.retur_of_item_id || null,
        part_id: pri.part_id,
        part_number: pri.part_number,
        part_name: pri.part_name,
        satuan: pri.satuan,
        qty_kirim: Number(i.qty_kirim),
        qty_terima: Number(i.qty_terima),
        status: i.status,
        alasan_tidak_sesuai: i.alasan_tidak_sesuai || null,
        catatan_komplain: komplain ? i.catatan_komplain?.trim() || null : null,
        resolution_status: komplain ? "open" : null,
      };
    }),
  );
  if (itemsError) {
    await removeGr();
    return { error: itemsError.message };
  }

  // Verifikasi ulang setelah insert: GR lain yang dibuat bersamaan bisa
  // lolos cek sisa yang sama.
  const after = await fetchPrItemGrSummary(supabase, prItemIds);
  let raceError = checkPrCapacity(prItemById, after.summary);
  if (!raceError) {
    const afterById = new Map(after.items.map((g: any) => [g.id, g]));
    for (const parentId of ulangByParent.keys()) {
      const parent: any = afterById.get(parentId);
      if (parent && rawReturLeft(parent, after.links.childrenByParent.get(parentId) || []) < 0) {
        raceError = `${parent.part_number}: kirim ulang melebihi sisa retur (bentrok dengan GR lain). Coba lagi.`;
        break;
      }
    }
  }
  if (raceError) {
    await removeGr();
    return { error: raceError };
  }

  const posting = await applyConsignmentChanges(
    supabase,
    items
      .filter((i) => Number(i.qty_terima) > 0)
      .map((i) => {
        const pri: any = prItemById.get(i.pr_item_id);
        return {
          vendorId: pr.pr_vendor_id,
          cabangId: pr.cabang_id,
          partId: pri.part_id,
          delta: Number(i.qty_terima),
          label: pri.part_number,
          notes: `GR ${grKode} (PR ${pr.pr_kode}): ${pri.part_number} ${pri.part_name} diterima${i.retur_of_item_id ? " (kirim ulang retur)" : ""}`,
        };
      }),
    { type: "GR", referenceId: grKode, actorId: user.id },
  );
  if (!posting.ok) {
    await removeGr();
    return { error: posting.error };
  }

  await syncReturStatus(supabase, Array.from(ulangByParent.keys()));

  revalidateConsignment();
  return { success: true, data: gr };
}

/**
 * Lengkapi item GR dengan status retur (tidak sesuai, diserahkan, kirim
 * ulang, ditutup, sisa) + asal retur untuk item kirim ulang.
 */
async function enrichGrItems(supabase: any, items: any[]) {
  const returIds = items.filter((i) => Number(i.qty_kirim) > Number(i.qty_terima)).map((i) => i.id);
  const links = await fetchReturLinks(supabase, returIds);
  const parentIds = Array.from(new Set(items.map((i) => i.retur_of_item_id).filter(Boolean)));
  const parentKode = new Map<number, string>();
  if (parentIds.length) {
    const { data } = await supabase
      .from("vendor_consignment_gr_items")
      .select("id, vendor_consignment_gr(gr_kode)")
      .in("id", parentIds);
    for (const p of data || []) parentKode.set(p.id, rel(p, "vendor_consignment_gr")?.gr_kode ?? "");
  }
  for (const i of items) {
    i.retur = computeReturState(i, links);
    i.kirim_ulang_list = links.childrenByParent.get(i.id) || [];
    i.serah_list = links.serahByItem.get(i.id) || [];
    i.retur_of_gr_kode = i.retur_of_item_id ? parentKode.get(i.retur_of_item_id) ?? null : null;
  }
  return items;
}

export async function getConsignmentGrList() {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("vendor_consignment_gr")
    .select(
      "*, prs(pr_kode), vendors(vendor_name, vendor_no), cabang(nama_cabang), vendor_consignment_gr_items(*)",
    )
    .order("gr_tanggal", { ascending: false })
    .order("id", { ascending: false })
    .limit(1000);
  if (error) return { data: [], error: error.message };
  const rows = data || [];
  try {
    await enrichGrItems(
      supabase,
      rows.flatMap((gr: any) => gr.vendor_consignment_gr_items || []),
    );
  } catch (e: any) {
    return { data: rows, error: e?.message || "Gagal memuat status retur." };
  }
  for (const gr of rows) {
    (gr.vendor_consignment_gr_items || []).sort((a: any, b: any) => a.id - b.id);
  }
  return { data: rows, error: null as string | null };
}

/** Detail satu GR + batas edit per item (untuk halaman edit GR). */
export async function getConsignmentGrDetail(grId: number) {
  const supabase = await createClient();
  const { data: gr, error } = await supabase
    .from("vendor_consignment_gr")
    .select("*, prs(pr_kode), vendors(vendor_name, vendor_no), cabang(nama_cabang), vendor_consignment_gr_items(*)")
    .eq("id", grId)
    .maybeSingle();
  if (error) return { data: null, error: error.message };
  if (!gr) return { data: null, error: "GR tidak ditemukan." };
  const items: any[] = (gr.vendor_consignment_gr_items || []).sort((a: any, b: any) => a.id - b.id);
  try {
    await enrichGrItems(supabase, items);
    const prItemIds = Array.from(new Set(items.map((i) => i.pr_item_id)));
    const [{ data: prItems }, sum] = await Promise.all([
      supabase.from("pr_items").select("id, qty").in("id", prItemIds),
      fetchPrItemGrSummary(supabase, prItemIds),
    ]);
    const prQty = new Map((prItems || []).map((p: any) => [p.id, Number(p.qty) || 0]));
    const sumById = new Map(sum.items.map((g: any) => [g.id, g]));
    for (const i of items) {
      const s = sum.summary.get(i.pr_item_id) || { qty_gr: 0, qty_retur: 0 };
      // Qty tidak sesuai minimal = yang sudah dikirim ulang / ditutup /
      // diserahkan fisik (tidak bisa dibatalkan lewat edit).
      i.min_tidak_sesuai = Math.max(i.retur.qty_kirim_ulang + i.retur.qty_ditutup, i.retur.qty_diserahkan);
      if (i.retur_of_item_id) {
        const parent: any = sumById.get(i.retur_of_item_id);
        const left = parent ? computeReturState(parent, sum.links).qty_outstanding : 0;
        i.max_kirim = Number(i.qty_kirim) + left;
      } else {
        i.max_kirim = Number(i.qty_kirim) + Math.max(0, (prQty.get(i.pr_item_id) || 0) - s.qty_gr - s.qty_retur);
      }
      i.pr_qty = prQty.get(i.pr_item_id) || 0;
    }
  } catch (e: any) {
    return { data: null, error: e?.message || "Gagal memuat detail GR." };
  }
  return { data: { ...gr, vendor_consignment_gr_items: items }, error: null as string | null };
}

export type ConsignmentGrEditInput = {
  gr_tanggal: string;
  no_surat_jalan: string;
  catatan?: string | null;
  alasan_edit: string;
  items: {
    id: number;
    qty_kirim: number;
    qty_terima: number;
    alasan_tidak_sesuai?: string | null;
    catatan_komplain?: string | null;
  }[];
};

/**
 * Edit GR Konsinyasi (moderator/admin/PPIC). Header (tanggal, surat jalan,
 * catatan) + qty item. Perubahan qty sesuai langsung mengoreksi stok
 * konsinyasi (kartu stok GR_EDIT); ditolak kalau stoknya sudah
 * ditransfer/dipakai. Item tidak bisa ditambah/dihapus (pakai GR baru / hapus
 * GR). Qty tidak sesuai tidak boleh turun di bawah yang sudah dikirim ulang /
 * ditutup / diserahkan.
 */
export async function updateConsignmentGr(grId: number, data: ConsignmentGrEditInput) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const roles = await getRoleNames(supabase, user.id);
  if (!isConsignmentManager(roles))
    return { error: "Hanya moderator/admin/PPIC yang dapat mengedit GR Konsinyasi." };

  const noSj = data.no_surat_jalan?.trim();
  if (!noSj) return { error: "No. surat jalan supplier wajib diisi." };
  if (!data.gr_tanggal) return { error: "Tanggal GR wajib diisi." };
  const alasanEdit = data.alasan_edit?.trim();
  if (!alasanEdit) return { error: "Alasan edit wajib diisi." };

  const { data: current, error: curErr } = await getConsignmentGrDetail(grId);
  if (curErr || !current) return { error: curErr || "GR tidak ditemukan." };
  const oldItems: any[] = current.vendor_consignment_gr_items;
  const oldById = new Map(oldItems.map((i) => [i.id, i]));

  const input = data.items || [];
  if (input.length !== oldItems.length || input.some((i) => !oldById.has(i.id)))
    return { error: "Daftar item tidak cocok dengan GR. Muat ulang halaman." };

  const nextItems: any[] = [];
  for (const i of input) {
    const old = oldById.get(i.id);
    const next: any = {
      id: old.id,
      qty_kirim: Number(i.qty_kirim),
      qty_terima: Number(i.qty_terima),
      // Komplain catatan saja (qty sama) tetap komplain.
      status: old.status,
      alasan_tidak_sesuai: i.alasan_tidak_sesuai ?? null,
      catatan_komplain: i.catatan_komplain ?? null,
    };
    if (next.qty_kirim === next.qty_terima && Number(old.qty_kirim) > Number(old.qty_terima)) next.status = "sesuai";
    const err = normalizeGrItem(next, old.part_number);
    if (err) return { error: err };
    const tidak = next.qty_kirim - next.qty_terima;
    if (tidak < old.min_tidak_sesuai)
      return {
        error: `${old.part_number}: qty tidak sesuai minimal ${old.min_tidak_sesuai} (sudah dikirim ulang ${old.retur.qty_kirim_ulang}, ditutup ${old.retur.qty_ditutup}, diserahkan ${old.retur.qty_diserahkan}).`,
      };
    nextItems.push({ old, next });
  }

  // Simulasi qty baru terhadap PR & retur asal (untuk item kirim ulang).
  const prItemIds = Array.from(new Set(oldItems.map((i) => i.pr_item_id)));
  const override = new Map(nextItems.map(({ next }) => [next.id, { qty_kirim: next.qty_kirim, qty_terima: next.qty_terima }]));
  const { data: prItems } = await supabase
    .from("pr_items")
    .select("id, part_number, qty")
    .in("id", prItemIds);
  const prItemById = new Map((prItems || []).map((p: any) => [p.id, p]));
  const sim = await fetchPrItemGrSummary(supabase, prItemIds, override);
  const capErr = checkPrCapacity(prItemById, sim.summary);
  if (capErr) return { error: capErr };
  const simById = new Map(sim.items.map((g: any) => [g.id, g]));
  for (const { old } of nextItems) {
    if (!old.retur_of_item_id) continue;
    const parent: any = simById.get(old.retur_of_item_id);
    if (parent && rawReturLeft(parent, sim.links.childrenByParent.get(parent.id) || []) < 0)
      return { error: `${old.part_number}: qty kirim ulang melebihi qty retur di GR ${old.retur_of_gr_kode ?? ""}.` };
  }

  // Koreksi stok konsinyasi sebesar selisih qty sesuai.
  const stockChanges = nextItems
    .map(({ old, next }) => ({
      vendorId: current.vendor_id,
      cabangId: current.cabang_id,
      partId: old.part_id,
      delta: next.qty_terima - Number(old.qty_terima),
      label: old.part_number,
      notes: `Edit GR ${current.gr_kode}: ${old.part_number} sesuai ${old.qty_terima} -> ${next.qty_terima}. ${alasanEdit}`,
    }))
    .filter((c) => c.delta !== 0);
  const posting = await applyConsignmentChanges(supabase, stockChanges, {
    type: "GR_EDIT",
    referenceId: current.gr_kode,
    actorId: user.id,
  });
  if (!posting.ok)
    return { error: `Stok konsinyasi tidak cukup untuk dikurangi (barang sudah ditransfer/dipakai). ${posting.error}` };
  const revertStock = async () => {
    await applyConsignmentChanges(
      supabase,
      stockChanges.map((c) => ({ ...c, delta: -c.delta, notes: `Batal edit GR ${current.gr_kode}` })),
      { type: "GR_EDIT", referenceId: current.gr_kode, actorId: user.id },
    );
  };

  const { error: headErr } = await supabase
    .from("vendor_consignment_gr")
    .update({ gr_tanggal: data.gr_tanggal, no_surat_jalan: noSj, catatan: data.catatan?.trim() || null })
    .eq("id", grId);
  if (headErr) {
    await revertStock();
    return { error: headErr.message };
  }
  for (const { old, next } of nextItems) {
    const komplain = next.status === "komplain";
    const patch: any = {
      qty_kirim: next.qty_kirim,
      qty_terima: next.qty_terima,
      status: next.status,
      alasan_tidak_sesuai: next.alasan_tidak_sesuai || null,
      catatan_komplain: komplain ? next.catatan_komplain?.trim() || null : null,
    };
    if (!komplain) {
      patch.resolution_status = null;
      patch.catatan_resolusi = null;
      patch.qty_ditutup = 0;
    } else if (!old.resolution_status) {
      patch.resolution_status = "open";
    }
    const { error } = await supabase.from("vendor_consignment_gr_items").update(patch).eq("id", old.id);
    if (error) {
      await revertStock();
      return { error: `Gagal menyimpan ${old.part_number}: ${error.message}` };
    }
  }

  await syncReturStatus(supabase, [
    ...oldItems.map((i) => i.id),
    ...oldItems.map((i) => i.retur_of_item_id).filter(Boolean),
  ]);

  const changes: string[] = [];
  if (data.gr_tanggal !== String(current.gr_tanggal).slice(0, 10)) changes.push("tanggal");
  if (noSj !== current.no_surat_jalan) changes.push("surat jalan");
  if ((data.catatan?.trim() || null) !== (current.catatan || null)) changes.push("catatan");
  const itemChanged = nextItems.filter(
    ({ old, next }) =>
      Number(old.qty_kirim) !== next.qty_kirim ||
      Number(old.qty_terima) !== next.qty_terima ||
      (old.alasan_tidak_sesuai || null) !== (next.alasan_tidak_sesuai || null) ||
      (old.catatan_komplain || null) !== (next.catatan_komplain?.trim() || null),
  );
  if (itemChanged.length) changes.push(`${itemChanged.length} item`);
  await writeLog(supabase, user, {
    doc_type: "gr",
    doc_id: grId,
    doc_kode: current.gr_kode,
    action: "edit",
    summary: `Edit GR: ${changes.join(", ") || "tanpa perubahan"}. Alasan: ${alasanEdit}`,
    changes: {
      header_before: {
        gr_tanggal: current.gr_tanggal,
        no_surat_jalan: current.no_surat_jalan,
        catatan: current.catatan,
      },
      header_after: { gr_tanggal: data.gr_tanggal, no_surat_jalan: noSj, catatan: data.catatan?.trim() || null },
      items: itemChanged.map(({ old, next }) => ({
        part_number: old.part_number,
        kirim: [Number(old.qty_kirim), next.qty_kirim],
        sesuai: [Number(old.qty_terima), next.qty_terima],
        alasan: [old.alasan_tidak_sesuai || null, next.alasan_tidak_sesuai || null],
      })),
    },
  });

  revalidateConsignment();
  return { success: true };
}

/** Tutup komplain catatan saja (qty sesuai = qty kirim). */
export async function resolveConsignmentGrComplaint(itemId: number, catatanResolusi: string) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const catatan = catatanResolusi?.trim();
  if (!catatan) return { error: "Catatan penyelesaian wajib diisi." };

  const { data: item } = await supabase
    .from("vendor_consignment_gr_items")
    .select("id, qty_kirim, qty_terima")
    .eq("id", itemId)
    .maybeSingle();
  if (item && Number(item.qty_kirim) > Number(item.qty_terima))
    return { error: "Item ini punya barang retur. Selesaikan lewat menu Retur Konsinyasi (kirim ulang / tutup retur)." };

  const { data, error } = await supabase
    .from("vendor_consignment_gr_items")
    .update({ resolution_status: "selesai", catatan_resolusi: catatan })
    .eq("id", itemId)
    .eq("status", "komplain")
    .eq("resolution_status", "open")
    .select("id");
  if (error) return { error: error.message };
  if (!data || data.length === 0) return { error: "Komplain tidak ditemukan atau sudah selesai." };

  revalidatePath("/vendor-consignment/gr");
  return { success: true };
}

/**
 * Hapus GR (moderator/admin/PPIC): stok konsinyasi yang masuk lewat GR ini
 * dikurangi lagi. Ditolak kalau barangnya sudah ditransfer/dipakai (stok
 * konsinyasi di gudang itu tidak cukup), kalau returnya sudah dikirim ulang
 * (hapus GR kirim ulangnya dulu) atau sudah diserahkan lewat Surat Retur --
 * jaring pengaman salah input, bukan jalur retur.
 */
export async function deleteConsignmentGr(grId: number) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const roles = await getRoleNames(supabase, user.id);
  if (!isConsignmentManager(roles))
    return { error: "Hanya moderator/admin/PPIC yang dapat menghapus GR Konsinyasi." };

  const { data: gr } = await supabase
    .from("vendor_consignment_gr")
    .select("id, gr_kode, vendor_consignment_gr_items(id, retur_of_item_id)")
    .eq("id", grId)
    .maybeSingle();
  if (!gr) return { error: "GR tidak ditemukan." };

  const grItems: any[] = gr.vendor_consignment_gr_items || [];
  const links = await fetchReturLinks(supabase, grItems.map((i) => i.id));
  const ownIds = new Set(grItems.map((i) => i.id));
  const ulang = Array.from(links.childrenByParent.values())
    .flat()
    .filter((c) => !ownIds.has(c.id));
  if (ulang.length)
    return {
      error: `Retur GR ini sudah dikirim ulang lewat ${Array.from(new Set(ulang.map((c) => c.gr_kode))).join(", ")}. Hapus GR kirim ulang itu dulu.`,
    };
  const serah = Array.from(links.serahByItem.values()).flat();
  if (serah.length)
    return {
      error: `Barang retur GR ini sudah diserahkan lewat ${Array.from(new Set(serah.map((s) => s.rt_kode))).join(", ")}. Hapus Surat Retur itu dulu.`,
    };

  const net = await fetchConsignmentNet(supabase, ["GR", "GR_EDIT", "GR_CANCEL"], gr.gr_kode);
  const reverse = Array.from(net.values())
    .filter((r) => r.qty !== 0)
    .map((r) => ({ ...r, delta: -r.qty, notes: `Pembatalan GR ${gr.gr_kode}` }));
  const res = await applyConsignmentChanges(supabase, reverse, {
    type: "GR_CANCEL",
    referenceId: gr.gr_kode,
    actorId: user.id,
  });
  if (!res.ok) {
    return {
      error: `Tidak bisa menghapus: sebagian barang GR ini sudah ditransfer/dipakai. ${res.error}`,
    };
  }

  const { error } = await supabase.from("vendor_consignment_gr").delete().eq("id", grId);
  if (error) {
    // Kembalikan stok yang tadi dibalik.
    await applyConsignmentChanges(
      supabase,
      reverse.map((r) => ({ ...r, delta: -r.delta, notes: `Batal hapus GR ${gr.gr_kode}` })),
      { type: "GR", referenceId: gr.gr_kode, actorId: user.id },
    );
    return { error: error.message };
  }

  // GR kirim ulang dihapus -> retur asalnya kembali menunggu kirim ulang.
  await syncReturStatus(
    supabase,
    grItems.map((i) => i.retur_of_item_id).filter(Boolean),
  );

  revalidateConsignment();
  return { success: true };
}

// ============================================================
// RETUR KONSINYASI (barang tidak sesuai saat GR)
// ============================================================

/** Semua item GR yang punya qty tidak sesuai, lengkap dengan status retur. */
export async function getConsignmentReturList() {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("vendor_consignment_gr_items")
    .select(
      "*, vendor_consignment_gr!inner(id, gr_kode, gr_tanggal, no_surat_jalan, pr_id, vendor_id, cabang_id, prs(pr_kode), vendors(vendor_name, vendor_no), cabang(nama_cabang))",
    )
    .eq("status", "komplain")
    .order("id", { ascending: false })
    .limit(3000);
  if (error) return { data: [], error: error.message };
  const rows = (data || []).filter((i: any) => Number(i.qty_kirim) > Number(i.qty_terima));
  try {
    await enrichGrItems(supabase, rows);
  } catch (e: any) {
    return { data: [], error: e?.message || "Gagal memuat status retur." };
  }
  return {
    data: rows.map((i: any) => ({ ...i, gr: rel(i, "vendor_consignment_gr") })),
    error: null as string | null,
  };
}

/**
 * Tutup retur tanpa kirim ulang (vendor tidak mengganti barang). Sisa qty
 * yang menunggu kirim ulang dilepas -> kembali jadi sisa PR biasa.
 * Purchasing/moderator/admin/PPIC.
 */
export async function closeConsignmentRetur(itemId: number, catatan: string) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const roles = await getRoleNames(supabase, user.id);
  if (!roles.some((r) => [...CONSIGNMENT_MANAGER_ROLES, "purchasing"].includes(r)))
    return { error: "Hanya purchasing/moderator/admin/PPIC yang dapat menutup retur tanpa kirim ulang." };
  const note = catatan?.trim();
  if (!note) return { error: "Catatan penutupan wajib diisi." };

  const { data: item } = await supabase
    .from("vendor_consignment_gr_items")
    .select("id, gr_id, part_number, qty_kirim, qty_terima, qty_ditutup, alasan_tidak_sesuai, vendor_consignment_gr(gr_kode)")
    .eq("id", itemId)
    .maybeSingle();
  if (!item) return { error: "Item retur tidak ditemukan." };
  const links = await fetchReturLinks(supabase, [item.id]);
  const st = computeReturState(item, links);
  if (st.qty_outstanding <= 0) return { error: "Tidak ada qty yang menunggu kirim ulang." };

  const { data, error } = await supabase
    .from("vendor_consignment_gr_items")
    .update({ qty_ditutup: st.qty_ditutup + st.qty_outstanding, catatan_resolusi: note })
    .eq("id", item.id)
    .eq("qty_ditutup", st.qty_ditutup)
    .select("id");
  if (error) return { error: error.message };
  if (!data || data.length === 0) return { error: "Retur sedang diubah proses lain. Muat ulang lalu coba lagi." };

  await syncReturStatus(supabase, [item.id]);
  await writeLog(supabase, user, {
    doc_type: "gr",
    doc_id: item.gr_id,
    doc_kode: rel(item, "vendor_consignment_gr")?.gr_kode,
    action: "tutup_retur",
    summary: `Retur ${item.part_number} ditutup tanpa kirim ulang (${st.qty_outstanding}). ${note}`,
  });
  revalidateConsignment();
  return { success: true };
}

/** Surat Retur: serah fisik barang tidak sesuai ke supplier. */
export async function createConsignmentRetur(data: {
  rt_tanggal: string;
  penerima?: string;
  no_referensi?: string;
  catatan?: string;
  items: { gr_item_id: number; qty: number }[];
}) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Tidak terautentikasi." };
  const items = (data.items || []).filter((i) => Number(i.qty) > 0);
  if (items.length === 0) return { error: "Pilih minimal satu barang retur." };
  if (items.some((i) => !isPositiveInt(i.qty))) return { error: "Qty retur harus bilangan bulat > 0." };
  if (new Set(items.map((i) => i.gr_item_id)).size !== items.length)
    return { error: "Item retur yang sama tidak boleh muncul dua kali." };
  if (!data.rt_tanggal) return { error: "Tanggal retur wajib diisi." };

  const ids = items.map((i) => i.gr_item_id);
  const { data: rows } = await supabase
    .from("vendor_consignment_gr_items")
    .select("id, part_id, part_number, part_name, satuan, qty_kirim, qty_terima, qty_ditutup, alasan_tidak_sesuai, vendor_consignment_gr(vendor_id, cabang_id)")
    .in("id", ids);
  const byId = new Map((rows || []).map((r: any) => [r.id, r]));
  if (items.some((i) => !byId.has(i.gr_item_id))) return { error: "Ada item retur yang tidak ditemukan." };
  const heads = (rows || []).map((r: any) => rel(r, "vendor_consignment_gr"));
  const vendorId = heads[0]?.vendor_id;
  const cabangId = heads[0]?.cabang_id;
  if (heads.some((h: any) => h?.vendor_id !== vendorId || h?.cabang_id !== cabangId))
    return { error: "Satu Surat Retur hanya untuk satu vendor dan satu gudang." };

  const links = await fetchReturLinks(supabase, ids);
  for (const i of items) {
    const r: any = byId.get(i.gr_item_id);
    if (!needsPhysicalReturn(r.alasan_tidak_sesuai))
      return { error: `${r.part_number}: alasan "kurang" / data lama tidak punya barang fisik untuk diretur.` };
    const st = computeReturState(r, links);
    if (Number(i.qty) > st.qty_perlu_serah)
      return { error: `${r.part_number}: sisa barang yang belum diserahkan ${st.qty_perlu_serah}, diisi ${i.qty}.` };
  }

  const { data: kode, error: kodeError } = await supabase.rpc("generate_vendor_consignment_retur_kode");
  if (kodeError || !kode) return { error: kodeError?.message || "Gagal membuat kode Surat Retur." };

  const { data: rt, error: rtErr } = await supabase
    .from("vendor_consignment_retur")
    .insert([
      {
        rt_kode: kode as string,
        rt_tanggal: data.rt_tanggal,
        vendor_id: vendorId,
        cabang_id: cabangId,
        penerima: data.penerima?.trim() || null,
        no_referensi: data.no_referensi?.trim() || null,
        catatan: data.catatan?.trim() || null,
        created_by: user.id,
      },
    ])
    .select()
    .single();
  if (rtErr) return { error: rtErr.message };
  const removeRt = async () => {
    await supabase.from("vendor_consignment_retur").delete().eq("id", rt.id);
  };

  const { error: itemsErr } = await supabase.from("vendor_consignment_retur_items").insert(
    items.map((i) => {
      const r: any = byId.get(i.gr_item_id);
      return {
        retur_id: rt.id,
        gr_item_id: r.id,
        part_id: r.part_id,
        part_number: r.part_number,
        part_name: r.part_name,
        satuan: r.satuan,
        qty: Number(i.qty),
      };
    }),
  );
  if (itemsErr) {
    await removeRt();
    return { error: itemsErr.message };
  }

  // Cek ulang: Surat Retur lain yang dibuat bersamaan.
  const after = await fetchReturLinks(supabase, ids);
  for (const i of items) {
    const r: any = byId.get(i.gr_item_id);
    const diserahkan = (after.serahByItem.get(r.id) || []).reduce((a, s) => a + s.qty, 0);
    if (diserahkan > Number(r.qty_kirim) - Number(r.qty_terima)) {
      await removeRt();
      return { error: `${r.part_number}: qty retur bentrok dengan Surat Retur lain. Muat ulang data.` };
    }
  }

  await syncReturStatus(supabase, ids);
  revalidateConsignment();
  return { success: true, data: rt };
}

export async function getConsignmentReturDocs() {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("vendor_consignment_retur")
    .select("*, vendors(vendor_name, vendor_no), cabang(nama_cabang), vendor_consignment_retur_items(id, part_number, part_name, satuan, qty)")
    .order("rt_tanggal", { ascending: false })
    .order("id", { ascending: false })
    .limit(1000);
  if (error) return { data: [], error: error.message };
  return { data: data || [], error: null as string | null };
}

/** Detail Surat Retur (untuk cetak). */
export async function getConsignmentReturDoc(id: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("vendor_consignment_retur")
    .select(
      "*, vendors(vendor_name, vendor_no, address, pic_name, contact_name, telephone), cabang(nama_cabang), vendor_consignment_retur_items(*, vendor_consignment_gr_items(alasan_tidak_sesuai, catatan_komplain, qty_kirim, qty_terima, vendor_consignment_gr(gr_kode, gr_tanggal, no_surat_jalan, prs(pr_kode))))",
    )
    .eq("id", id)
    .maybeSingle();
  if (error) return { data: null, error: error.message };
  if (!data) return { data: null, error: "Surat Retur tidak ditemukan." };
  data.vendor_consignment_retur_items = (data.vendor_consignment_retur_items || []).sort((a: any, b: any) => a.id - b.id);
  return { data, error: null as string | null };
}

/** Hapus Surat Retur (pembuat atau moderator/admin/PPIC); tidak ada efek stok. */
export async function deleteConsignmentRetur(id: number) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const { data: rt } = await supabase
    .from("vendor_consignment_retur")
    .select("id, rt_kode, created_by, vendor_consignment_retur_items(gr_item_id)")
    .eq("id", id)
    .maybeSingle();
  if (!rt) return { error: "Surat Retur tidak ditemukan." };
  const roles = await getRoleNames(supabase, user.id);
  if (!isConsignmentManager(roles) && rt.created_by !== user.id)
    return { error: "Hanya pembuat atau moderator/admin/PPIC yang dapat menghapus Surat Retur." };
  const { error } = await supabase.from("vendor_consignment_retur").delete().eq("id", id);
  if (error) return { error: error.message };
  await syncReturStatus(
    supabase,
    (rt.vendor_consignment_retur_items || []).map((i: any) => i.gr_item_id),
  );
  await writeLog(supabase, user, {
    doc_type: "retur",
    doc_id: id,
    doc_kode: rt.rt_kode,
    action: "delete",
    summary: `Surat Retur ${rt.rt_kode} dihapus.`,
  });
  revalidateConsignment();
  return { success: true };
}

// ============================================================
// STOK KONSINYASI
// ============================================================

export async function getConsignmentStockList(params?: {
  vendorId?: number | null;
  cabangId?: number | null;
  hideEmpty?: boolean;
}) {
  const supabase = await createClient();
  let q = supabase
    .from("vendor_consignment_stock")
    .select(
      "id, vendor_id, cabang_id, part_id, qty, updated_at, vendors(vendor_name, vendor_no), cabang(nama_cabang), barang(part_number, part_name, part_satuan)",
    )
    .order("updated_at", { ascending: false })
    .limit(5000);
  if (params?.vendorId) q = q.eq("vendor_id", params.vendorId);
  if (params?.cabangId) q = q.eq("cabang_id", params.cabangId);
  if (params?.hideEmpty !== false) q = q.neq("qty", 0);
  const { data, error } = await q;
  if (error) return { data: [], error: error.message };
  return { data: data || [], error: null as string | null };
}

export async function getConsignmentMovements(key: {
  vendorId: number;
  cabangId: number;
  partId: number;
}) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("vendor_consignment_movements")
    .select("id, qty_change, type, reference_id, notes, created_at, profiles:created_by(nama)")
    .eq("vendor_id", key.vendorId)
    .eq("cabang_id", key.cabangId)
    .eq("part_id", key.partId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(500);
  if (error) {
    // Relasi created_by -> profiles belum tentu terdeteksi PostgREST.
    const { data: plain, error: plainError } = await supabase
      .from("vendor_consignment_movements")
      .select("id, qty_change, type, reference_id, notes, created_at")
      .eq("vendor_id", key.vendorId)
      .eq("cabang_id", key.cabangId)
      .eq("part_id", key.partId)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(500);
    if (plainError) return { data: [], error: plainError.message };
    return { data: plain || [], error: null as string | null };
  }
  return { data: data || [], error: null as string | null };
}

/**
 * Stock opname konsinyasi (per 3 bulan): set qty aktual hasil hitung fisik.
 * Selisihnya dicatat sebagai ADJUSTMENT di kartu stok. Moderator/admin/PPIC.
 */
export async function adjustConsignmentStock(data: {
  vendorId: number;
  cabangId: number;
  partId: number;
  qtyAktual: number;
  catatan: string;
}) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const roles = await getRoleNames(supabase, user.id);
  if (!isConsignmentManager(roles))
    return { error: "Hanya moderator/admin/PPIC yang dapat melakukan stock opname konsinyasi." };
  if (!Number.isInteger(Number(data.qtyAktual)) || Number(data.qtyAktual) < 0)
    return { error: "Qty aktual harus bilangan bulat >= 0." };
  const catatan = data.catatan?.trim();
  if (!catatan) return { error: "Catatan stock opname wajib diisi." };

  const key = { vendorId: data.vendorId, cabangId: data.cabangId, partId: data.partId };
  const current = await changeConsignmentStock(supabase, key, 0);
  if (!current.ok) return { error: current.error };
  const delta = Number(data.qtyAktual) - current.before;
  if (delta === 0) return { success: true, delta: 0 };

  const ref = `OPNAME-${new Date().toISOString().slice(0, 10)}`;
  const res = await applyConsignmentChanges(
    supabase,
    [{ ...key, delta, notes: `Stock opname: ${current.before} -> ${data.qtyAktual}. ${catatan}` }],
    { type: "ADJUSTMENT", referenceId: ref, actorId: user.id },
  );
  if (!res.ok) return { error: res.error };

  revalidatePath("/vendor-consignment/stock");
  return { success: true, delta };
}

const today = () => new Date().toISOString().slice(0, 10);

async function requireConsignmentManager(action: string) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" as string, supabase, user: null };
  const roles = await getRoleNames(supabase, user.id);
  if (!isConsignmentManager(roles))
    return { error: `Hanya moderator/admin/PPIC yang dapat ${action}.`, supabase, user: null };
  return { error: null, supabase, user };
}

/**
 * Koreksi qty stok konsinyasi (+/-) di luar stock opname, mis. salah hitung
 * saat GR lama. Tercatat di kartu stok sebagai KOREKSI.
 */
export async function correctConsignmentStock(data: {
  vendorId: number;
  cabangId: number;
  partId: number;
  delta: number;
  catatan: string;
}) {
  const auth = await requireConsignmentManager("mengoreksi stok konsinyasi");
  if (auth.error || !auth.user) return { error: auth.error };
  const { supabase, user } = auth;
  const delta = Number(data.delta);
  if (!Number.isInteger(delta) || delta === 0) return { error: "Qty koreksi harus bilangan bulat selain 0." };
  const catatan = data.catatan?.trim();
  if (!catatan) return { error: "Alasan koreksi wajib diisi." };

  const res = await applyConsignmentChanges(
    supabase,
    [
      {
        vendorId: data.vendorId,
        cabangId: data.cabangId,
        partId: data.partId,
        delta,
        notes: `Koreksi qty ${delta > 0 ? "+" : ""}${delta}. ${catatan}`,
      },
    ],
    { type: "KOREKSI", referenceId: `KOREKSI-${today()}`, actorId: user.id },
  );
  if (!res.ok) return { error: res.error };
  revalidatePath("/vendor-consignment/stock");
  return { success: true };
}

/**
 * Pindah stok konsinyasi ke gudang dan/atau vendor lain (koreksi salah catat,
 * part tetap). Bukan pengganti Item Transfer untuk pengiriman fisik ke site.
 */
export async function moveConsignmentStock(data: {
  vendorId: number;
  cabangId: number;
  partId: number;
  toVendorId: number;
  toCabangId: number;
  qty: number;
  catatan: string;
}) {
  const auth = await requireConsignmentManager("memindahkan stok konsinyasi");
  if (auth.error || !auth.user) return { error: auth.error };
  const { supabase, user } = auth;
  const qty = Number(data.qty);
  if (!isPositiveInt(qty)) return { error: "Qty pindah harus bilangan bulat > 0." };
  if (!data.toVendorId || !data.toCabangId) return { error: "Vendor & gudang tujuan wajib dipilih." };
  if (Number(data.toVendorId) === Number(data.vendorId) && Number(data.toCabangId) === Number(data.cabangId))
    return { error: "Vendor & gudang tujuan sama dengan asal." };
  const catatan = data.catatan?.trim();
  if (!catatan) return { error: "Alasan pindah wajib diisi." };

  const [{ data: fromNames }, { data: toNames }] = await Promise.all([
    supabase.from("cabang").select("nama_cabang").eq("id", data.cabangId).maybeSingle(),
    supabase.from("cabang").select("nama_cabang").eq("id", data.toCabangId).maybeSingle(),
  ]);
  const { data: vendors } = await supabase
    .from("vendors")
    .select("id, vendor_name")
    .in("id", [data.vendorId, data.toVendorId]);
  const vName = (id: number) => (vendors || []).find((v: any) => v.id === Number(id))?.vendor_name ?? id;
  const from = `${vName(data.vendorId)} @ ${fromNames?.nama_cabang ?? data.cabangId}`;
  const to = `${vName(data.toVendorId)} @ ${toNames?.nama_cabang ?? data.toCabangId}`;

  // Pengurangan dulu: kalau stok asal tidak cukup, tidak ada yang berubah.
  const res = await applyConsignmentChanges(
    supabase,
    [
      { vendorId: data.vendorId, cabangId: data.cabangId, partId: data.partId, delta: -qty, notes: `Pindah ke ${to}. ${catatan}` },
      {
        vendorId: Number(data.toVendorId),
        cabangId: Number(data.toCabangId),
        partId: data.partId,
        delta: qty,
        notes: `Pindah dari ${from}. ${catatan}`,
      },
    ],
    { type: "KOREKSI_PINDAH", referenceId: `PINDAH-${today()}`, actorId: user.id },
  );
  if (!res.ok) return { error: res.error };
  revalidatePath("/vendor-consignment/stock");
  return { success: true };
}

/**
 * Input saldo stok konsinyasi manual (vendor + gudang + part), mis. migrasi
 * stok titipan lama yang belum pernah di-GR. Catatan: stok ini tidak punya
 * GR/PR, jadi kalau nanti dipakai & direkonsil, PO Rekonsil butuh item PR
 * Konsinyasi yang sudah di-GR untuk alokasi FIFO.
 */
export async function addConsignmentStockInitial(data: {
  vendorId: number;
  cabangId: number;
  partId: number;
  qty: number;
  catatan: string;
}) {
  const auth = await requireConsignmentManager("menambah stok awal konsinyasi");
  if (auth.error || !auth.user) return { error: auth.error };
  const { supabase, user } = auth;
  if (!data.vendorId || !data.cabangId || !data.partId) return { error: "Vendor, gudang, dan part wajib dipilih." };
  if (!isPositiveInt(data.qty)) return { error: "Qty harus bilangan bulat > 0." };
  const catatan = data.catatan?.trim();
  if (!catatan) return { error: "Catatan wajib diisi." };

  const { data: part } = await supabase
    .from("barang")
    .select("id")
    .eq("id", data.partId)
    .is("deleted_at", null)
    .maybeSingle();
  if (!part) return { error: "Part tidak ditemukan di master barang." };

  const res = await applyConsignmentChanges(
    supabase,
    [{ vendorId: data.vendorId, cabangId: data.cabangId, partId: data.partId, delta: Number(data.qty), notes: `Saldo awal. ${catatan}` }],
    { type: "SALDO_AWAL", referenceId: `SALDO-${today()}`, actorId: user.id },
  );
  if (!res.ok) return { error: res.error };
  revalidatePath("/vendor-consignment/stock");
  return { success: true };
}

/**
 * Item MR site tujuan yang masih outstanding + stok konsinyasi vendor di
 * gudang asal -- untuk tombol "Ambil dari MR Site" di Item Transfer
 * konsinyasi ("Monitoring MR Site -> kirim barang ke site").
 */
export async function getConsignmentMrOutstanding(params: {
  keCabangId: number;
  dariCabangId: number;
  vendorId: number;
}) {
  const supabase = await createClient();
  const { data: rows, error } = await supabase
    .from("mr_items")
    .select("id, part_id, part_number, part_name, satuan, item_status, mrs!inner(id, mr_kode, mr_tanggal, mr_status, cabang_id)")
    .eq("mrs.cabang_id", params.keCabangId)
    .eq("mrs.mr_status", "approved")
    .limit(1000);
  if (error) return { data: [], error: error.message };

  const active = (rows || []).filter((r: any) => r.item_status !== "rejected");
  const [outstanding, stockMap] = await Promise.all([
    computeMrItemsOutstandingForTransfer(
      supabase,
      active.map((r: any) => r.id),
    ),
    fetchConsignmentStockMap(
      supabase,
      params.vendorId,
      params.dariCabangId,
      Array.from(new Set(active.map((r: any) => r.part_id))),
    ),
  ]);

  const data = active
    .map((r: any) => {
      const mr = rel(r, "mrs");
      return {
        mr_item_id: r.id,
        mr_id: mr?.id,
        mr_kode: mr?.mr_kode,
        mr_tanggal: mr?.mr_tanggal,
        part_id: r.part_id,
        part_number: r.part_number,
        part_name: r.part_name,
        satuan: r.satuan,
        outstanding: outstanding.get(r.id)?.outstanding ?? 0,
        stok_konsinyasi: stockMap.get(r.part_id) || 0,
      };
    })
    .filter((r) => r.outstanding > 0)
    .sort(
      (a, b) =>
        Number(b.stok_konsinyasi > 0) - Number(a.stok_konsinyasi > 0) ||
        String(a.mr_tanggal).localeCompare(String(b.mr_tanggal)),
    );
  return { data, error: null as string | null };
}

// ============================================================
// REKONSIL SITE + BAST
// ============================================================

function nextDay(ymd: string) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Baris SPB konsinyasi (site + vendor + periode) yang belum direkonsil.
 * Qty = qty SPB - yang sudah diretur. Baris yang masih punya Return SPB
 * menunggu approval dilewati dulu supaya qty-nya tidak berubah setelah
 * direkonsil.
 */
export async function getRekonsilCandidates(params: {
  cabangId: number;
  vendorId: number;
  periodeAwal: string;
  periodeAkhir: string;
  /** Edit rekonsil: baris milik rekonsil ini tetap dianggap kandidat. */
  rekonsilId?: number | null;
}) {
  const supabase = await createClient();
  if (!params.cabangId || !params.vendorId || !params.periodeAwal || !params.periodeAkhir)
    return { data: [], skipped: [], error: "Site, vendor, dan periode wajib diisi." };
  if (params.periodeAwal > params.periodeAkhir)
    return { data: [], skipped: [], error: "Periode awal tidak boleh setelah periode akhir." };

  const { data: rows, error } = await supabase
    .from("spb_details")
    .select(
      "id, spb_id, part_id, dtl_spb_part_number, dtl_spb_part_name, dtl_spb_part_satuan, dtl_spb_qty, dtl_spb_qty_returned, spb!inner(spb_no, spb_tanggal, spb_status, spb_is_deleted, cabang_id, spb_kode_unit)",
    )
    // Sumber barang per item: hanya item konsinyasi vendor ini (SPB boleh
    // campur item Stok GMI / vendor lain).
    .eq("dtl_spb_is_consignment", true)
    .eq("dtl_spb_vendor_id", params.vendorId)
    .eq("spb.cabang_id", params.cabangId)
    .eq("spb.spb_is_deleted", false)
    .neq("spb.spb_status", "CANCELLED")
    .gte("spb.spb_tanggal", params.periodeAwal)
    .lt("spb.spb_tanggal", nextDay(params.periodeAkhir))
    .limit(2000);
  if (error) return { data: [], skipped: [], error: error.message };

  const ids = (rows || []).map((r: any) => r.id);
  const [{ data: reconciled }, { data: openReturns }] = await Promise.all([
    ids.length
      ? supabase.from("vendor_consignment_rekonsil_items").select("spb_detail_id, rekonsil_id").in("spb_detail_id", ids)
      : Promise.resolve({ data: [] as any[] }),
    ids.length
      ? supabase
          .from("return_spb_details")
          .select("spb_dtl_id, return_spb!inner(rtn_kode, approval_status)")
          .in("spb_dtl_id", ids)
          .eq("return_spb.approval_status", "open")
      : Promise.resolve({ data: [] as any[] }),
  ]);
  const reconciledSet = new Set(
    (reconciled || [])
      .filter((r: any) => !params.rekonsilId || r.rekonsil_id !== params.rekonsilId)
      .map((r: any) => r.spb_detail_id),
  );
  const openReturnSet = new Set((openReturns || []).map((r: any) => r.spb_dtl_id));

  const data: any[] = [];
  const skipped: { spb_no: string; part_number: string; alasan: string }[] = [];
  for (const r of rows || []) {
    if (reconciledSet.has(r.id)) continue;
    const spb = rel(r, "spb");
    const qty = (Number(r.dtl_spb_qty) || 0) - (Number(r.dtl_spb_qty_returned) || 0);
    if (openReturnSet.has(r.id)) {
      skipped.push({
        spb_no: spb?.spb_no,
        part_number: r.dtl_spb_part_number,
        alasan: "Return SPB masih menunggu approval",
      });
      continue;
    }
    if (qty <= 0) continue;
    data.push({
      spb_detail_id: r.id,
      spb_id: r.spb_id,
      spb_no: spb?.spb_no,
      spb_tanggal: spb?.spb_tanggal ? String(spb.spb_tanggal).slice(0, 10) : null,
      kode_unit: spb?.spb_kode_unit ?? null,
      part_id: r.part_id,
      part_number: r.dtl_spb_part_number,
      part_name: r.dtl_spb_part_name,
      satuan: r.dtl_spb_part_satuan,
      qty,
    });
  }
  data.sort((a, b) => String(a.spb_tanggal).localeCompare(String(b.spb_tanggal)) || a.spb_id - b.spb_id);
  return { data, skipped, error: null as string | null };
}

export async function createRekonsil(data: {
  rk_tanggal: string;
  cabang_id: number;
  vendor_id: number;
  periode_awal: string;
  periode_akhir: string;
  pic_admin?: string;
  pic_pjo?: string;
  catatan?: string;
  spb_detail_ids: number[];
}) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Tidak terautentikasi." };
  if (!data.spb_detail_ids || data.spb_detail_ids.length === 0)
    return { error: "Pilih minimal satu baris SPB." };

  const candidates = await getRekonsilCandidates({
    cabangId: data.cabang_id,
    vendorId: data.vendor_id,
    periodeAwal: data.periode_awal,
    periodeAkhir: data.periode_akhir,
  });
  if (candidates.error) return { error: candidates.error };
  const byId = new Map(candidates.data.map((c: any) => [c.spb_detail_id, c]));
  const chosen = Array.from(new Set(data.spb_detail_ids)).map((id) => byId.get(id));
  if (chosen.some((c) => !c))
    return { error: "Sebagian baris SPB sudah direkonsil atau tidak lagi memenuhi syarat. Muat ulang data." };

  const { data: kode, error: kodeError } = await supabase.rpc("generate_vendor_consignment_rekonsil_kode");
  if (kodeError || !kode) return { error: kodeError?.message || "Gagal membuat kode rekonsil." };

  const { data: rk, error: rkError } = await supabase
    .from("vendor_consignment_rekonsil")
    .insert([
      {
        rk_kode: kode as string,
        rk_tanggal: data.rk_tanggal,
        cabang_id: data.cabang_id,
        vendor_id: data.vendor_id,
        periode_awal: data.periode_awal,
        periode_akhir: data.periode_akhir,
        pic_admin: data.pic_admin?.trim() || null,
        pic_pjo: data.pic_pjo?.trim() || null,
        catatan: data.catatan?.trim() || null,
        created_by: user.id,
      },
    ])
    .select()
    .single();
  if (rkError) return { error: rkError.message };

  const { error: itemsError } = await supabase.from("vendor_consignment_rekonsil_items").insert(
    chosen.map((c: any) => ({
      rekonsil_id: rk.id,
      spb_detail_id: c.spb_detail_id,
      spb_id: c.spb_id,
      spb_no: c.spb_no,
      spb_tanggal: c.spb_tanggal,
      part_id: c.part_id,
      part_number: c.part_number,
      part_name: c.part_name,
      satuan: c.satuan,
      qty: c.qty,
    })),
  );
  if (itemsError) {
    await supabase.from("vendor_consignment_rekonsil").delete().eq("id", rk.id);
    // UNIQUE spb_detail_id: rekonsil lain baru saja mengambil baris yang sama.
    return {
      error: itemsError.code === "23505"
        ? "Sebagian baris SPB baru saja direkonsil oleh dokumen lain. Muat ulang data."
        : itemsError.message,
    };
  }

  revalidatePath("/vendor-consignment/rekonsil");
  return { success: true, data: rk };
}

export type RekonsilEditInput = {
  rk_tanggal: string;
  periode_awal: string;
  periode_akhir: string;
  pic_admin?: string;
  pic_pjo?: string;
  catatan?: string;
  spb_detail_ids: number[];
};

/**
 * Edit Rekonsil Site (BAST ikut data terbaru saat dicetak ulang).
 *  - Draft  : tanggal, periode, PIC, catatan, dan baris SPB (tambah/hapus).
 *             Pembuat atau moderator/admin/PPIC.
 *  - Final  : hanya PIC & catatan (BAST sudah ditandatangani; ubah baris
 *             SPB -> kembalikan ke draft dulu). Purchasing/moderator/admin/PPIC.
 *  - Sudah PO: tidak bisa diedit.
 * Site & vendor tidak bisa diubah (buat rekonsil baru).
 */
export async function updateRekonsil(id: number, data: RekonsilEditInput) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const { data: rk } = await supabase
    .from("vendor_consignment_rekonsil")
    .select("*, vendor_consignment_rekonsil_items(id, spb_detail_id, qty)")
    .eq("id", id)
    .maybeSingle();
  if (!rk) return { error: "Rekonsil tidak ditemukan." };
  if (rk.po_id) return { error: "Rekonsil sudah punya PO, tidak bisa diedit." };
  const roles = await getRoleNames(supabase, user.id);
  const isMod = isConsignmentManager(roles);

  const header = {
    pic_admin: data.pic_admin?.trim() || null,
    pic_pjo: data.pic_pjo?.trim() || null,
    catatan: data.catatan?.trim() || null,
  };
  const oldItems: any[] = rk.vendor_consignment_rekonsil_items || [];

  if (rk.status === "final") {
    if (!isMod && !roles.includes("purchasing"))
      return { error: "Hanya purchasing/moderator/admin/PPIC yang dapat mengedit rekonsil final." };
    const { data: upd, error } = await supabase
      .from("vendor_consignment_rekonsil")
      .update(header)
      .eq("id", id)
      .eq("status", "final")
      .is("po_id", null)
      .select("id");
    if (error) return { error: error.message };
    if (!upd || upd.length === 0) return { error: "Rekonsil berubah (sudah ada PO / dikembalikan ke draft). Muat ulang." };
    await writeLog(supabase, user, {
      doc_type: "rekonsil",
      doc_id: id,
      doc_kode: rk.rk_kode,
      action: "edit",
      summary: "Edit rekonsil final: PIC / catatan.",
      changes: {
        before: { pic_admin: rk.pic_admin, pic_pjo: rk.pic_pjo, catatan: rk.catatan },
        after: header,
      },
    });
    revalidatePath("/vendor-consignment/rekonsil");
    return { success: true };
  }

  if (!isMod && rk.created_by !== user.id)
    return { error: "Hanya pembuat atau moderator/admin/PPIC yang dapat mengedit rekonsil draft." };
  if (!data.rk_tanggal || !data.periode_awal || !data.periode_akhir)
    return { error: "Tanggal dan periode wajib diisi." };
  const wanted = Array.from(new Set(data.spb_detail_ids || []));
  if (wanted.length === 0) return { error: "Pilih minimal satu baris SPB." };

  const candidates = await getRekonsilCandidates({
    cabangId: rk.cabang_id,
    vendorId: rk.vendor_id,
    periodeAwal: data.periode_awal,
    periodeAkhir: data.periode_akhir,
    rekonsilId: id,
  });
  if (candidates.error) return { error: candidates.error };
  const byId = new Map(candidates.data.map((c: any) => [c.spb_detail_id, c]));
  if (wanted.some((d) => !byId.has(d)))
    return {
      error: "Sebagian baris SPB di luar periode, sudah direkonsil dokumen lain, atau tidak lagi memenuhi syarat. Tarik ulang data.",
    };

  const oldByDetail = new Map(oldItems.map((i) => [i.spb_detail_id, i]));
  const wantedSet = new Set(wanted);
  const removed = oldItems.filter((i) => !wantedSet.has(i.spb_detail_id));
  const added = wanted.filter((d) => !oldByDetail.has(d)).map((d) => byId.get(d));
  // Qty baris lama ikut diperbarui (mis. ada Return SPB sejak rekonsil dibuat).
  const qtyChanged = wanted
    .filter((d) => oldByDetail.has(d) && Number(oldByDetail.get(d).qty) !== Number(byId.get(d).qty))
    .map((d) => ({ id: oldByDetail.get(d).id, qty: byId.get(d).qty }));

  const { data: upd, error: headErr } = await supabase
    .from("vendor_consignment_rekonsil")
    .update({ ...header, rk_tanggal: data.rk_tanggal, periode_awal: data.periode_awal, periode_akhir: data.periode_akhir })
    .eq("id", id)
    .eq("status", "draft")
    .select("id");
  if (headErr) return { error: headErr.message };
  if (!upd || upd.length === 0) return { error: "Rekonsil sudah final. Muat ulang." };

  if (removed.length) {
    const { error } = await supabase
      .from("vendor_consignment_rekonsil_items")
      .delete()
      .in("id", removed.map((i) => i.id));
    if (error) return { error: error.message };
  }
  for (const q of qtyChanged) {
    const { error } = await supabase.from("vendor_consignment_rekonsil_items").update({ qty: q.qty }).eq("id", q.id);
    if (error) return { error: error.message };
  }
  if (added.length) {
    const { error } = await supabase.from("vendor_consignment_rekonsil_items").insert(
      added.map((c: any) => ({
        rekonsil_id: id,
        spb_detail_id: c.spb_detail_id,
        spb_id: c.spb_id,
        spb_no: c.spb_no,
        spb_tanggal: c.spb_tanggal,
        part_id: c.part_id,
        part_number: c.part_number,
        part_name: c.part_name,
        satuan: c.satuan,
        qty: c.qty,
      })),
    );
    if (error)
      return {
        error:
          error.code === "23505"
            ? "Sebagian baris SPB baru saja direkonsil oleh dokumen lain. Baris lain sudah tersimpan; tarik ulang data."
            : error.message,
      };
  }

  const changes: string[] = [];
  if (data.rk_tanggal !== String(rk.rk_tanggal).slice(0, 10)) changes.push("tanggal");
  if (data.periode_awal !== String(rk.periode_awal).slice(0, 10) || data.periode_akhir !== String(rk.periode_akhir).slice(0, 10))
    changes.push("periode");
  if (header.pic_admin !== rk.pic_admin || header.pic_pjo !== rk.pic_pjo) changes.push("PIC");
  if (header.catatan !== rk.catatan) changes.push("catatan");
  if (added.length) changes.push(`${added.length} baris SPB ditambah`);
  if (removed.length) changes.push(`${removed.length} baris SPB dihapus`);
  if (qtyChanged.length) changes.push(`${qtyChanged.length} qty baris diperbarui`);
  await writeLog(supabase, user, {
    doc_type: "rekonsil",
    doc_id: id,
    doc_kode: rk.rk_kode,
    action: "edit",
    summary: `Edit rekonsil draft: ${changes.join(", ") || "tanpa perubahan"}.`,
    changes: {
      before: {
        rk_tanggal: rk.rk_tanggal,
        periode_awal: rk.periode_awal,
        periode_akhir: rk.periode_akhir,
        pic_admin: rk.pic_admin,
        pic_pjo: rk.pic_pjo,
        catatan: rk.catatan,
      },
      after: { rk_tanggal: data.rk_tanggal, periode_awal: data.periode_awal, periode_akhir: data.periode_akhir, ...header },
      added: added.map((c: any) => `${c.spb_no} ${c.part_number}`),
      removed: removed.map((i) => i.spb_detail_id),
    },
  });

  revalidatePath("/vendor-consignment/rekonsil");
  return { success: true };
}

export async function getRekonsilList() {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("vendor_consignment_rekonsil")
    .select(
      "*, cabang(nama_cabang), vendors(vendor_name, vendor_no), pos(po_kode, po_status), vendor_consignment_rekonsil_items(id, qty)",
    )
    .order("rk_tanggal", { ascending: false })
    .order("id", { ascending: false })
    .limit(1000);
  if (error) return { data: [], error: error.message };
  return { data: data || [], error: null as string | null };
}

export async function getRekonsilDetail(id: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("vendor_consignment_rekonsil")
    .select(
      "*, cabang(nama_cabang), vendors(vendor_name, vendor_no, address, pic_name, contact_name, telephone), pos(id, po_kode, po_status, po_tanggal), vendor_consignment_rekonsil_items(*)",
    )
    .eq("id", id)
    .maybeSingle();
  if (error) return { data: null, error: error.message };
  if (!data) return { data: null, error: "Rekonsil tidak ditemukan." };
  data.vendor_consignment_rekonsil_items = (data.vendor_consignment_rekonsil_items || []).sort(
    (a: any, b: any) =>
      String(a.spb_tanggal).localeCompare(String(b.spb_tanggal)) || a.spb_id - b.spb_id || a.id - b.id,
  );
  return { data, error: null as string | null };
}

/** BAST ditandatangani -> final, siap dibuatkan PO oleh purchasing. */
export async function finalizeRekonsil(id: number) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const { data, error } = await supabase
    .from("vendor_consignment_rekonsil")
    .update({ status: "final", finalized_at: new Date().toISOString(), finalized_by: user.id })
    .eq("id", id)
    .eq("status", "draft")
    .select("id");
  if (error) return { error: error.message };
  if (!data || data.length === 0) return { error: "Rekonsil sudah final atau tidak ditemukan." };
  revalidatePath("/vendor-consignment/rekonsil");
  return { success: true };
}

/** Kembalikan ke draft (koreksi feedback), selama belum ada PO. */
export async function reopenRekonsil(id: number) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const roles = await getRoleNames(supabase, user.id);
  if (!roles.some((r) => [...CONSIGNMENT_MANAGER_ROLES, "purchasing"].includes(r)))
    return { error: "Hanya purchasing/moderator/admin/PPIC yang dapat membuka kembali rekonsil." };
  const { data, error } = await supabase
    .from("vendor_consignment_rekonsil")
    .update({ status: "draft", finalized_at: null, finalized_by: null })
    .eq("id", id)
    .eq("status", "final")
    .is("po_id", null)
    .select("id");
  if (error) return { error: error.message };
  if (!data || data.length === 0) return { error: "Rekonsil tidak bisa dibuka kembali (belum final atau sudah ada PO)." };
  revalidatePath("/vendor-consignment/rekonsil");
  return { success: true };
}

export async function deleteRekonsil(id: number) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const { data: rk } = await supabase
    .from("vendor_consignment_rekonsil")
    .select("id, status, po_id, created_by")
    .eq("id", id)
    .maybeSingle();
  if (!rk) return { error: "Rekonsil tidak ditemukan." };
  if (rk.po_id) return { error: "Rekonsil sudah punya PO. Hapus PO-nya dulu." };
  const roles = await getRoleNames(supabase, user.id);
  const isMod = isConsignmentManager(roles);
  if (!isMod && !(rk.status === "draft" && rk.created_by === user.id))
    return { error: "Hanya pembuat (selama draft) atau moderator/admin/PPIC yang dapat menghapus rekonsil." };

  const { data, error } = await supabase
    .from("vendor_consignment_rekonsil")
    .delete()
    .eq("id", id)
    .is("po_id", null)
    .select("id");
  if (error) return { error: error.message };
  if (!data || data.length === 0) return { error: "Rekonsil sudah punya PO atau sudah dihapus." };
  revalidatePath("/vendor-consignment/rekonsil");
  return { success: true };
}

/** Invoice & payment vendor atas PO Rekonsil (purchasing/finance). */
export async function updateRekonsilBilling(
  id: number,
  data: {
    invoice_no?: string | null;
    invoice_tanggal?: string | null;
    payment_status: "unpaid" | "paid";
    paid_at?: string | null;
  },
) {
  const { supabase, user } = await requireUser();
  if (!user) return { error: "Session expired" };
  const roles = await getRoleNames(supabase, user.id);
  if (!roles.some((r) => ["purchasing", "finance", ...CONSIGNMENT_MANAGER_ROLES].includes(r)))
    return { error: "Hanya purchasing/finance/moderator/admin/PPIC yang dapat mengubah tagihan." };
  if (!["unpaid", "paid"].includes(data.payment_status)) return { error: "Status payment tidak valid." };

  const { data: rk } = await supabase
    .from("vendor_consignment_rekonsil")
    .select("id, po_id")
    .eq("id", id)
    .maybeSingle();
  if (!rk) return { error: "Rekonsil tidak ditemukan." };
  if (!rk.po_id) return { error: "Buat PO Rekonsil dulu sebelum mencatat invoice/payment." };

  const { error } = await supabase
    .from("vendor_consignment_rekonsil")
    .update({
      invoice_no: data.invoice_no?.trim() || null,
      invoice_tanggal: data.invoice_tanggal || null,
      payment_status: data.payment_status,
      paid_at: data.payment_status === "paid" ? data.paid_at || new Date().toISOString().slice(0, 10) : null,
    })
    .eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/vendor-consignment/rekonsil");
  return { success: true };
}

/**
 * Pratinjau PO Rekonsil: qty rekonsil per part dialokasikan FIFO ke item PR
 * Konsinyasi vendor yang sama. Server mengulang alokasi yang sama saat PO
 * benar-benar dibuat (createPurchaseOrder po_jenis 'konsinyasi').
 */
export async function getRekonsilPoPreview(id: number) {
  const supabase = await createClient();
  const detail = await getRekonsilDetail(id);
  if (detail.error || !detail.data) return { data: null, error: detail.error };
  const rk: any = detail.data;
  if (rk.status !== "final") return { data: null, error: "Rekonsil belum final (BAST belum ditandatangani)." };
  if (rk.po_id) return { data: null, error: `Rekonsil ini sudah punya PO ${rk.pos?.po_kode ?? ""}.` };

  const qtyByPart = await fetchRekonsilQtyByPart(supabase, id);
  const { lines, shortages } = await allocateFifoPrItems(supabase, rk.vendor_id, qtyByPart);
  const partInfo = new Map(
    (rk.vendor_consignment_rekonsil_items || []).map((i: any) => [i.part_id, i]),
  );
  return {
    data: {
      rekonsil: rk,
      lines,
      shortages: shortages.map((s) => ({
        ...s,
        part_number: (partInfo.get(s.part_id) as any)?.part_number ?? String(s.part_id),
      })),
    },
    error: null as string | null,
  };
}
