"use server";

import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import {
  completedFilterStatuses,
  normalizeDocumentStatus,
  toCompletedIfLegacy,
} from "@/lib/document-status";
import { fetchPoItemJcUsage, isNonPrPoItem } from "@/lib/po-non-pr";
import { recomputeMrItemsFulfillment } from "@/lib/mr-fulfillment";
import { orIlikePattern } from "@/lib/supabase/search-filter";

/**
 * JOB COSTING SERVICES
 */
export async function getJobCostingList(params?: {
  search?: string;
  status?: string;
  cabang_id?: number;
  page?: number;
  limit?: number;
}) {
  const supabase = await createClient();
  const page = params?.page ?? 1;
  const limit = params?.limit ?? 25;
  const from = (page - 1) * limit;

  let query = supabase
    .from("job_costing")
    .select(
      "*, cabang!job_costing_cabang_id_fkey(nama_cabang), job_costing_items(id, unit_price, qty), job_costing_finish_parts(id, qty)",
      {
        count: "exact",
      },
    )
    .order("created_at", { ascending: false });

  if (params?.search) {
    query = query.or(
      `job_kode.ilike.${orIlikePattern(params.search)},description.ilike.${orIlikePattern(params.search)},finish_part.ilike.${orIlikePattern(params.search)}`,
    );
  }
  if (params?.status && params.status !== "all") {
    if (params.status === "completed") {
      query = query.in("status", completedFilterStatuses());
    } else {
      query = query.eq("status", params.status);
    }
  }
  if (params?.cabang_id) {
    query = query.eq("cabang_id", params.cabang_id);
  }

  query = query.range(from, from + limit - 1);

  const { data, error, count } = await query;
  if (error) return { data: [], count: 0, error: error.message };
  return { data: data ?? [], count: count ?? 0 };
}

export async function getJobCostingById(id: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("job_costing")
    .select(
      "*, cabang!job_costing_cabang_id_fkey(nama_cabang), finish_part_cabang:cabang!job_costing_finish_part_cabang_id_fkey(nama_cabang), job_costing_items(*, source_cabang:cabang!job_costing_items_source_cabang_id_fkey(nama_cabang), source_customer:customers!job_costing_items_source_customer_id_fkey(customer_name), po:po_id(po_kode)), job_costing_finish_parts(*, cabang:cabang!job_costing_finish_parts_cabang_id_fkey(nama_cabang), customer:customers!job_costing_finish_parts_customer_id_fkey(customer_name), mr_item:mr_items(mrs(mr_kode)))",
    )
    .eq("id", id)
    .single();

  if (error) return { error: error.message };

  let creator_nama: string | null = null;
  if (data?.created_by) {
    const { data: profileData } = await supabase
      .from("profiles")
      .select("nama")
      .eq("id", data.created_by)
      .maybeSingle();
    creator_nama = profileData?.nama || null;
  }

  return { data: { ...data, creator_nama } };
}

async function getCurrentUserRoles() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return {
      user: null,
      roles: [] as string[],
      error: "Tidak terautentikasi.",
    };
  }

  const { data: roleRows, error } = await supabase
    .from("user_roles")
    .select("roles(name)")
    .eq("user_id", user.id);

  if (error) {
    return { user, roles: [] as string[], error: error.message };
  }

  const roles = (roleRows || [])
    .map((r: any) => r.roles?.name)
    .filter(Boolean) as string[];

  return { user, roles, error: null as string | null };
}

async function canManageJobCostingStatus() {
  const { user, roles, error } = await getCurrentUserRoles();
  if (error || !user) return { allowed: false, error: error || "Unauthorized" };

  const allowed = roles.some((r) => ["admin", "moderator"].includes(r));
  return {
    allowed,
    error: allowed
      ? null
      : "Akses ditolak. Hanya admin/moderator yang diizinkan mengubah status.",
  };
}

async function canManageJobCostingItems(jobId: number) {
  const supabase = await createClient();
  const { user, roles, error } = await getCurrentUserRoles();
  if (error || !user) return { allowed: false, error: error || "Unauthorized" };

  const { data: job, error: jobError } = await supabase
    .from("job_costing")
    .select("created_by, status")
    .eq("id", jobId)
    .single();

  if (jobError || !job) {
    return {
      allowed: false,
      error: jobError?.message || "Job Costing tidak ditemukan.",
    };
  }

  if (job.status !== "open") {
    return {
      allowed: false,
      error: "Item hanya bisa diubah saat status masih open.",
    };
  }

  const isAdminLike = roles.some((r) => ["admin", "moderator"].includes(r));
  const isOwner = job.created_by === user.id;

  return {
    allowed: isAdminLike || isOwner,
    error:
      isAdminLike || isOwner
        ? null
        : "Akses ditolak. Hanya pembuat job/admin/moderator yang boleh mengubah item.",
  };
}

const STOCK_APPLIED_STATUSES = new Set(["approved", "completed"]);

function shouldApplyStock(status: string): boolean {
  return STOCK_APPLIED_STATUSES.has(normalizeDocumentStatus(status));
}

// Lokasi stok Job Costing bisa berupa cabang (gudang GMI/GIS) ATAU customer
// (stok konsinyasi di lokasi customer, tabel `customer_stock` -- analog cara
// consignment_penerimaan-actions.ts memindahkan stok ke customer_stock).
// Tepat satu dari cabangId/customerId harus terisi.
type StockLine = {
  partId: number;
  cabangId?: number | null;
  customerId?: number | null;
  qty: number;
  label: string;
};

type StockOpResult = { success: true } | { success: false; error: string };

function locationTable(line: StockLine): "stock" | "customer_stock" {
  return line.customerId ? "customer_stock" : "stock";
}

function locationColumn(line: StockLine): "customer_id" | "cabang_id" {
  return line.customerId ? "customer_id" : "cabang_id";
}

function locationId(line: StockLine): number {
  return (line.customerId ?? line.cabangId) as number;
}

async function readLocationStock(
  supabase: Awaited<ReturnType<typeof createClient>>,
  line: StockLine,
): Promise<{ id: number; qty: number } | null> {
  const { data } = await supabase
    .from(locationTable(line))
    .select("id, qty")
    .eq("part_id", line.partId)
    .eq(locationColumn(line), locationId(line))
    .maybeSingle();
  return data ? { id: Number(data.id), qty: Number(data.qty) || 0 } : null;
}

async function updateLocationStockQty(
  supabase: Awaited<ReturnType<typeof createClient>>,
  line: StockLine,
  stockId: number,
  newQty: number,
  expectedOldQty: number,
) {
  return supabase
    .from(locationTable(line))
    .update({ qty: newQty })
    .eq("id", stockId)
    .eq("qty", expectedOldQty)
    .select("id");
}

async function insertLocationStock(
  supabase: Awaited<ReturnType<typeof createClient>>,
  line: StockLine,
  qty: number,
) {
  return supabase
    .from(locationTable(line))
    .insert({ part_id: line.partId, [locationColumn(line)]: locationId(line), qty })
    .select("id")
    .single();
}

async function deleteLocationStock(
  supabase: Awaited<ReturnType<typeof createClient>>,
  line: StockLine,
  stockId: number,
) {
  return supabase.from(locationTable(line)).delete().eq("id", stockId);
}

// stock_movements adalah ledger khusus cabang (cabang_id NOT NULL) -- untuk
// lokasi customer, tidak ada ledger tersendiri, mengikuti pola yang sudah
// dipakai consignment-penerimaan-actions.ts (customer_stock diubah langsung
// tanpa insert movement).
async function logLocationStockMovement(
  supabase: Awaited<ReturnType<typeof createClient>>,
  line: StockLine,
  params: {
    qty_change: number;
    type: string;
    reference_id: string;
    notes: string;
    created_by: string;
  },
) {
  if (line.customerId) return;
  await supabase.from("stock_movements").insert({
    part_id: line.partId,
    cabang_id: line.cabangId,
    ...params,
  });
}

function aggregateStockLines(lines: StockLine[]): StockLine[] {
  const map = new Map<string, StockLine>();
  for (const line of lines) {
    const key = `${line.partId}:${line.cabangId ?? "-"}:${line.customerId ?? "-"}`;
    const existing = map.get(key);
    if (existing) {
      existing.qty += line.qty;
    } else {
      map.set(key, { ...line });
    }
  }
  return [...map.values()];
}

// Applies a job costing's stock effect (material OUT + finish part IN).
// Used both by createJobCosting (when the initial status is already in the
// applied bucket) and by updateJobCostingStatus (on transition into it).
async function applyJobCostingStock(
  supabase: Awaited<ReturnType<typeof createClient>>,
  params: {
    jobKode: string;
    userId: string;
    materialLines: StockLine[];
    finishPartLines: StockLine[];
  },
): Promise<StockOpResult> {
  const materialAgg = aggregateStockLines(params.materialLines);
  const finishAgg = aggregateStockLines(params.finishPartLines);

  // Phase 1: read-only validation, no mutation yet.
  const materialSnapshots: Array<{
    stockId: number;
    oldQty: number;
    newQty: number;
    line: StockLine;
  }> = [];
  for (const line of materialAgg) {
    const stockRow = await readLocationStock(supabase, line);

    if (!stockRow) {
      return {
        success: false,
        error: `Stok bahan ${line.label} tidak ditemukan pada lokasi asal terpilih.`,
      };
    }

    const oldQty = stockRow.qty;
    if (oldQty < line.qty) {
      return {
        success: false,
        error: `Stok bahan ${line.label} tidak mencukupi (tersedia: ${oldQty}, dibutuhkan: ${line.qty}).`,
      };
    }

    materialSnapshots.push({
      stockId: stockRow.id,
      oldQty,
      newQty: oldQty - line.qty,
      line,
    });
  }

  const finishSnapshots: Array<{
    stockId: number | null;
    oldQty: number;
    line: StockLine;
  }> = [];
  for (const line of finishAgg) {
    const stockRow = await readLocationStock(supabase, line);

    finishSnapshots.push({
      stockId: stockRow ? stockRow.id : null,
      oldQty: stockRow ? stockRow.qty : 0,
      line,
    });
  }

  // Phase 2: sequential mutation with manual rollback-on-failure.
  const appliedMaterial: Array<{ stockId: number; oldQty: number; line: StockLine }> = [];
  const appliedFinish: Array<{
    stockId: number;
    oldQty: number;
    wasInsert: boolean;
    line: StockLine;
  }> = [];

  async function rollbackAll() {
    for (const a of appliedMaterial) {
      await updateLocationStockQty(supabase, a.line, a.stockId, a.oldQty, a.oldQty);
    }
    for (const a of appliedFinish) {
      if (a.wasInsert) {
        await deleteLocationStock(supabase, a.line, a.stockId);
      } else {
        await updateLocationStockQty(supabase, a.line, a.stockId, a.oldQty, a.oldQty);
      }
    }
  }

  for (const snap of materialSnapshots) {
    const { data: updated, error: updErr } = await updateLocationStockQty(
      supabase,
      snap.line,
      snap.stockId,
      snap.newQty,
      snap.oldQty,
    );

    if (updErr || !updated || updated.length === 0) {
      await rollbackAll();
      return {
        success: false,
        error: `Stok bahan ${snap.line.label} berubah sejak awal pemrosesan, silakan coba lagi.`,
      };
    }
    appliedMaterial.push({ stockId: snap.stockId, oldQty: snap.oldQty, line: snap.line });

    await logLocationStockMovement(supabase, snap.line, {
      qty_change: -snap.line.qty,
      type: "JC_OUT",
      reference_id: params.jobKode,
      notes: "Pengurangan bahan Job Costing",
      created_by: params.userId,
    });
  }

  for (const snap of finishSnapshots) {
    if (snap.stockId) {
      const newQty = snap.oldQty + snap.line.qty;
      const { data: updated, error: updErr } = await updateLocationStockQty(
        supabase,
        snap.line,
        snap.stockId,
        newQty,
        snap.oldQty,
      );

      if (updErr || !updated || updated.length === 0) {
        await rollbackAll();
        return {
          success: false,
          error: `Stok finish part ${snap.line.label} berubah sejak awal pemrosesan, silakan coba lagi.`,
        };
      }
      appliedFinish.push({
        stockId: snap.stockId,
        oldQty: snap.oldQty,
        wasInsert: false,
        line: snap.line,
      });
    } else {
      const { data: inserted, error: insErr } = await insertLocationStock(
        supabase,
        snap.line,
        snap.line.qty,
      );

      if (insErr || !inserted) {
        await rollbackAll();
        return {
          success: false,
          error: `Gagal membuat stok finish part ${snap.line.label}, kemungkinan sudah dibuat proses lain. Silakan coba lagi.`,
        };
      }
      appliedFinish.push({
        stockId: Number(inserted.id),
        oldQty: 0,
        wasInsert: true,
        line: snap.line,
      });
    }

    await logLocationStockMovement(supabase, snap.line, {
      qty_change: snap.line.qty,
      type: "JC_IN",
      reference_id: params.jobKode,
      notes: "Penambahan finish part Job Costing",
      created_by: params.userId,
    });
  }

  return { success: true };
}

// Reverses a job costing's stock effect (material back IN, finish part back
// OUT). Used by updateJobCostingStatus on transition out of the applied
// bucket. Finish part reversal is blocked outright if it would take stock
// negative (it may have already been consumed elsewhere since being
// applied) -- material reversal is always safe since it only adds back.
async function reverseJobCostingStock(
  supabase: Awaited<ReturnType<typeof createClient>>,
  params: {
    jobKode: string;
    userId: string;
    materialLines: StockLine[];
    finishPartLines: StockLine[];
  },
): Promise<StockOpResult> {
  const materialAgg = aggregateStockLines(params.materialLines);
  const finishAgg = aggregateStockLines(params.finishPartLines);

  // Phase 1: read-only validation.
  const finishSnapshots: Array<{
    stockId: number;
    oldQty: number;
    line: StockLine;
  }> = [];
  for (const line of finishAgg) {
    const stockRow = await readLocationStock(supabase, line);

    const currentQty = stockRow ? stockRow.qty : 0;
    if (!stockRow || currentQty < line.qty) {
      return {
        success: false,
        error:
          `Tidak bisa mengubah status: stok finish part ${line.label} saat ini hanya ${currentQty}, ` +
          `padahal ${line.qty} perlu dikurangi akibat pembatalan status. Kemungkinan stok sudah ` +
          `terpakai/keluar sejak di-approve. Sesuaikan stok secara manual sebelum mengubah status job ini.`,
      };
    }

    finishSnapshots.push({
      stockId: stockRow.id,
      oldQty: currentQty,
      line,
    });
  }

  const materialSnapshots: Array<{
    stockId: number | null;
    oldQty: number;
    line: StockLine;
  }> = [];
  for (const line of materialAgg) {
    const stockRow = await readLocationStock(supabase, line);

    materialSnapshots.push({
      stockId: stockRow ? stockRow.id : null,
      oldQty: stockRow ? stockRow.qty : 0,
      line,
    });
  }

  // Phase 2: sequential mutation with manual rollback-on-failure.
  const appliedFinish: Array<{ stockId: number; oldQty: number; line: StockLine }> = [];
  const appliedMaterial: Array<{
    stockId: number;
    oldQty: number;
    wasInsert: boolean;
    line: StockLine;
  }> = [];

  async function rollbackAll() {
    for (const a of appliedFinish) {
      await updateLocationStockQty(supabase, a.line, a.stockId, a.oldQty, a.oldQty);
    }
    for (const a of appliedMaterial) {
      if (a.wasInsert) {
        await deleteLocationStock(supabase, a.line, a.stockId);
      } else {
        await updateLocationStockQty(supabase, a.line, a.stockId, a.oldQty, a.oldQty);
      }
    }
  }

  for (const snap of finishSnapshots) {
    const newQty = snap.oldQty - snap.line.qty;
    const { data: updated, error: updErr } = await updateLocationStockQty(
      supabase,
      snap.line,
      snap.stockId,
      newQty,
      snap.oldQty,
    );

    if (updErr || !updated || updated.length === 0) {
      await rollbackAll();
      return {
        success: false,
        error: `Stok finish part ${snap.line.label} berubah sejak awal pemrosesan, silakan coba lagi.`,
      };
    }
    appliedFinish.push({ stockId: snap.stockId, oldQty: snap.oldQty, line: snap.line });

    await logLocationStockMovement(supabase, snap.line, {
      qty_change: -snap.line.qty,
      type: "JC_IN_REVERSE",
      reference_id: params.jobKode,
      notes: "Pembatalan penerapan finish part Job Costing",
      created_by: params.userId,
    });
  }

  for (const snap of materialSnapshots) {
    if (snap.stockId) {
      const newQty = snap.oldQty + snap.line.qty;
      const { data: updated, error: updErr } = await updateLocationStockQty(
        supabase,
        snap.line,
        snap.stockId,
        newQty,
        snap.oldQty,
      );

      if (updErr || !updated || updated.length === 0) {
        await rollbackAll();
        return {
          success: false,
          error: `Stok bahan ${snap.line.label} berubah sejak awal pemrosesan, silakan coba lagi.`,
        };
      }
      appliedMaterial.push({
        stockId: snap.stockId,
        oldQty: snap.oldQty,
        wasInsert: false,
        line: snap.line,
      });
    } else {
      const { data: inserted, error: insErr } = await insertLocationStock(
        supabase,
        snap.line,
        snap.line.qty,
      );

      if (insErr || !inserted) {
        await rollbackAll();
        return {
          success: false,
          error: `Gagal mengembalikan stok bahan ${snap.line.label}. Silakan coba lagi.`,
        };
      }
      appliedMaterial.push({
        stockId: Number(inserted.id),
        oldQty: 0,
        wasInsert: true,
        line: snap.line,
      });
    }

    await logLocationStockMovement(supabase, snap.line, {
      qty_change: snap.line.qty,
      type: "JC_OUT_REVERSE",
      reference_id: params.jobKode,
      notes: "Pengembalian bahan Job Costing (pembatalan status)",
      created_by: params.userId,
    });
  }

  return { success: true };
}

// Bahan yang diambil dari item PO Non-PR (job_costing_items.po_item_id):
// part harus sama dengan item PO, dan total pemakaian (semua Job Costing
// non-rejected + baris baru ini) tidak boleh melebihi qty yang sudah diterima
// lewat RI. Mengembalikan po_id per po_item_id untuk diisi ke baris bahan.
async function validatePoItemMaterials(
  supabase: Awaited<ReturnType<typeof createClient>>,
  lines: { po_item_id: number; part_id: number; qty: number }[],
  excludeJobId?: number,
): Promise<{ error: string } | { poIdByPoItem: Map<number, number> }> {
  const poIdByPoItem = new Map<number, number>();
  if (lines.length === 0) return { poIdByPoItem };

  const ids = Array.from(new Set(lines.map((l) => l.po_item_id)));
  const { data: poItems } = await supabase
    .from("po_items")
    .select("id, po_id, part_id, part_number, qty_received, pr_item_id, so_item_id, pos!inner(po_kode, po_jenis)")
    .in("id", ids);
  const byId = new Map((poItems || []).map((r: any) => [r.id, r]));

  const usage = await fetchPoItemJcUsage(supabase, ids);
  if (excludeJobId) {
    const { data: ownRows } = await supabase
      .from("job_costing_items")
      .select("po_item_id, qty")
      .eq("job_id", excludeJobId)
      .in("po_item_id", ids);
    for (const r of ownRows || []) {
      const u = usage.get(r.po_item_id);
      if (u) u.qtyUsed -= Number(r.qty) || 0;
    }
  }

  const requested = new Map<number, number>();
  for (const line of lines) {
    const poItem: any = byId.get(line.po_item_id);
    if (!poItem) return { error: "Item PO referensi bahan tidak ditemukan." };
    const po = Array.isArray(poItem.pos) ? poItem.pos[0] : poItem.pos;
    if (!isNonPrPoItem(po, poItem)) {
      return { error: `Item ${poItem.part_number} (PO ${po?.po_kode || ""}) bukan item Non-PR.` };
    }
    if (poItem.part_id !== line.part_id) {
      return {
        error: `Bahan ${poItem.part_number} harus sama dengan part di item PO ${po?.po_kode}.`,
      };
    }
    requested.set(line.po_item_id, (requested.get(line.po_item_id) || 0) + line.qty);
    poIdByPoItem.set(line.po_item_id, poItem.po_id);
  }

  for (const [poItemId, qty] of requested) {
    const poItem: any = byId.get(poItemId);
    const po = Array.isArray(poItem.pos) ? poItem.pos[0] : poItem.pos;
    const sisa = (poItem.qty_received || 0) - (usage.get(poItemId)?.qtyUsed || 0);
    if (qty > sisa) {
      return {
        error: `Qty bahan ${poItem.part_number} (PO ${po?.po_kode}) melebihi sisa yang sudah diterima & belum di-Job Costing (sisa ${Math.max(0, sisa)}).`,
      };
    }
  }

  return { poIdByPoItem };
}

// Finish part yang "dikirim ke MR" (job_costing_finish_parts.mr_item_id):
// part harus sama dengan item MR, tujuannya gudang MR itu, MR sudah approved,
// dan qty tidak melebihi sisa kebutuhan MR (dikurangi yang sudah diterima +
// finish part Job Costing lain yang belum diterapkan & tidak rejected).
async function validateFinishPartsToMr(
  supabase: Awaited<ReturnType<typeof createClient>>,
  lines: { mr_item_id: number; part_id: number; qty: number; cabang_id?: number | null }[],
  excludeJobId?: number,
): Promise<{ error: string } | { ok: true }> {
  if (lines.length === 0) return { ok: true };
  const ids = Array.from(new Set(lines.map((l) => l.mr_item_id)));

  const [{ data: mrItems }, { data: pendingRows }] = await Promise.all([
    supabase
      .from("mr_items")
      .select("id, part_id, part_number, qty_request, qty_received, item_status, mrs!inner(mr_kode, mr_status, cabang_id)")
      .in("id", ids),
    supabase
      .from("job_costing_finish_parts")
      .select("mr_item_id, qty, job_id, job_costing!inner(status, stock_applied_at)")
      .in("mr_item_id", ids)
      .is("job_costing.stock_applied_at", null)
      .neq("job_costing.status", "rejected"),
  ]);
  const byId = new Map((mrItems || []).map((r: any) => [r.id, r]));
  const pending = new Map<number, number>();
  for (const r of pendingRows || []) {
    if (excludeJobId && r.job_id === excludeJobId) continue;
    pending.set(r.mr_item_id, (pending.get(r.mr_item_id) || 0) + Number(r.qty || 0));
  }

  const requested = new Map<number, number>();
  for (const line of lines) {
    const mrItem: any = byId.get(line.mr_item_id);
    if (!mrItem) return { error: "Item MR tujuan finish part tidak ditemukan." };
    const mr = Array.isArray(mrItem.mrs) ? mrItem.mrs[0] : mrItem.mrs;
    if (mr?.mr_status !== "approved") {
      return { error: `MR ${mr?.mr_kode} tidak berstatus approved (status: ${mr?.mr_status}).` };
    }
    if (mrItem.item_status === "rejected") {
      return { error: `Item ${mrItem.part_number} di MR ${mr?.mr_kode} sudah ditolak approver.` };
    }
    if (mrItem.part_id !== line.part_id) {
      return { error: `Finish part untuk MR ${mr?.mr_kode} harus part ${mrItem.part_number}.` };
    }
    if (!line.cabang_id || line.cabang_id !== mr.cabang_id) {
      return {
        error: `Finish part ${mrItem.part_number} untuk MR ${mr?.mr_kode} wajib dikirim ke gudang MR tersebut.`,
      };
    }
    requested.set(line.mr_item_id, (requested.get(line.mr_item_id) || 0) + line.qty);
  }

  for (const [mrItemId, qty] of requested) {
    const mrItem: any = byId.get(mrItemId);
    const mr = Array.isArray(mrItem.mrs) ? mrItem.mrs[0] : mrItem.mrs;
    const sisa =
      mrItem.qty_request - (mrItem.qty_received || 0) - (pending.get(mrItemId) || 0);
    if (qty > sisa) {
      return {
        error: `Qty finish part ${mrItem.part_number} melebihi sisa kebutuhan MR ${mr?.mr_kode} (sisa ${Math.max(0, sisa)}).`,
      };
    }
  }
  return { ok: true };
}

function finishPartMrItemIds(job: { job_costing_finish_parts?: unknown }): number[] {
  return ((job.job_costing_finish_parts as any[]) ?? [])
    .map((f) => f.mr_item_id)
    .filter((id: unknown): id is number => typeof id === "number");
}

export async function createJobCosting(data: {
  job_kode: string;
  cabang_id: number;
  description: string;
  finish_parts: {
    part_id: number;
    part_number?: string;
    part_name?: string;
    qty: number;
    cabang_id?: number | null;
    customer_id?: number | null;
    // Finish part ini dikirim untuk memenuhi item MR tsb (lihat
    // validateFinishPartsToMr / lib/mr-fulfillment.ts).
    mr_item_id?: number | null;
    notes?: string;
  }[];
  job_tanggal?: string;
  status?: "open" | "approved" | "completed" | "rejected";
  notes?: string;
  items: {
    part_id?: number | null;
    part_number?: string;
    part_name?: string;
    description: string;
    qty: number;
    unit: string;
    unit_price: number;
    po_id?: number | null;
    // Bahan dari item PO Non-PR (lihat validatePoItemMaterials).
    po_item_id?: number | null;
    source_cabang_id?: number | null;
    source_customer_id?: number | null;
    notes?: string;
  }[];
}) {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Tidak terautentikasi." };

  if (!data.finish_parts?.length) {
    return { error: "Tambahkan minimal satu finish part." };
  }

  for (const fp of data.finish_parts) {
    if (!fp.part_id || fp.part_id <= 0) {
      return { error: "Finish part wajib dipilih." };
    }
    const hasCabang = !!fp.cabang_id && fp.cabang_id > 0;
    const hasCustomer = !!fp.customer_id && fp.customer_id > 0;
    if (!hasCabang && !hasCustomer) {
      return {
        error: `Lokasi tujuan (gudang atau customer) finish part ${fp.part_number || "-"} wajib dipilih.`,
      };
    }
    if (hasCabang && hasCustomer) {
      return {
        error: `Finish part ${fp.part_number || "-"}: pilih salah satu, gudang ATAU customer, tidak boleh keduanya.`,
      };
    }
    if (!Number.isFinite(fp.qty) || fp.qty <= 0) {
      return {
        error: `Qty finish part ${fp.part_number || fp.part_name || "-"} wajib lebih dari 0.`,
      };
    }
  }

  if (!data.items?.length) {
    return { error: "Tambahkan minimal satu item bahan." };
  }

  for (const item of data.items) {
    if (!item.part_id || item.part_id <= 0) {
      return { error: "Part item wajib dipilih." };
    }
    const hasCabang = !!item.source_cabang_id && item.source_cabang_id > 0;
    const hasCustomer = !!item.source_customer_id && item.source_customer_id > 0;
    if (!hasCabang && !hasCustomer) {
      return {
        error: `Lokasi asal (gudang atau customer) part ${item.part_number || "-"} wajib dipilih.`,
      };
    }
    if (hasCabang && hasCustomer) {
      return {
        error: `Part ${item.part_number || "-"}: pilih salah satu, gudang ATAU customer, tidak boleh keduanya.`,
      };
    }
    if (!Number.isFinite(item.qty) || item.qty <= 0) {
      return {
        error: `Qty part ${item.part_number || item.part_name || "-"} wajib lebih dari 0.`,
      };
    }
  }

  // Check duplicate kode
  const { data: existing } = await supabase
    .from("job_costing")
    .select("id")
    .eq("job_kode", data.job_kode)
    .maybeSingle();
  if (existing) return { error: "Kode Job sudah digunakan." };

  const normalizedCreateStatus = toCompletedIfLegacy(data.status || "open");
  let poIdByPoItem = new Map<number, number>();
  if (normalizedCreateStatus !== "rejected") {
    const poCheck = await validatePoItemMaterials(
      supabase,
      data.items
        .filter((i) => i.po_item_id)
        .map((i) => ({ po_item_id: i.po_item_id!, part_id: i.part_id!, qty: i.qty })),
    );
    if ("error" in poCheck) return { error: poCheck.error };
    poIdByPoItem = poCheck.poIdByPoItem;

    const mrCheck = await validateFinishPartsToMr(
      supabase,
      data.finish_parts
        .filter((fp) => fp.mr_item_id)
        .map((fp) => ({
          mr_item_id: fp.mr_item_id!,
          part_id: fp.part_id,
          qty: fp.qty,
          cabang_id: fp.customer_id ? null : fp.cabang_id,
        })),
    );
    if ("error" in mrCheck) return { error: mrCheck.error };
  }

  const total_cost = data.items.reduce(
    (sum, item) => sum + item.qty * item.unit_price,
    0,
  );
  const normalizedStatus = toCompletedIfLegacy(data.status || "open");
  const primaryFinishPart = data.finish_parts[0];
  const finishPartSummary = data.finish_parts
    .map(
      (fp) => `${fp.part_number || "-"} - ${fp.part_name || "-"} (${fp.qty})`,
    )
    .join(", ");

  const { data: job, error } = await supabase
    .from("job_costing")
    .insert({
      job_kode: data.job_kode,
      cabang_id: data.cabang_id,
      description: data.description,
      finish_part_id: primaryFinishPart.part_id,
      finish_part_cabang_id: primaryFinishPart.cabang_id || null,
      qty_finish_part: primaryFinishPart.qty,
      finish_part: finishPartSummary || null,
      job_tanggal: data.job_tanggal || null,
      notes: data.notes || null,
      total_cost,
      status: normalizedStatus,
      created_by: user.id,
    })
    .select()
    .single();

  if (error) return { error: error.message };

  if (data.items.length > 0) {
    const itemRows = data.items.map((item) => ({
      job_id: job.id,
      part_id: item.part_id || null,
      part_number: item.part_number || null,
      part_name: item.part_name || null,
      description: item.description,
      qty: item.qty,
      unit: item.unit,
      unit_price: item.unit_price,
      po_id:
        (item.po_item_id ? poIdByPoItem.get(item.po_item_id) : null) ||
        item.po_id ||
        null,
      po_item_id: item.po_item_id || null,
      source_cabang_id: item.source_cabang_id || null,
      source_customer_id: item.source_customer_id || null,
      notes: item.notes || null,
    }));
    const { error: itemError } = await supabase
      .from("job_costing_items")
      .insert(itemRows);
    if (itemError) {
      await supabase.from("job_costing").delete().eq("id", job.id);
      return { error: itemError.message };
    }
  }

  const finishPartRows = data.finish_parts.map((fp) => ({
    job_id: job.id,
    part_id: fp.part_id,
    part_number: fp.part_number || null,
    part_name: fp.part_name || null,
    qty: fp.qty,
    cabang_id: fp.cabang_id || null,
    customer_id: fp.customer_id || null,
    mr_item_id: fp.mr_item_id || null,
    notes: fp.notes || null,
  }));
  const { error: fpError } = await supabase
    .from("job_costing_finish_parts")
    .insert(finishPartRows);
  if (fpError) {
    await supabase.from("job_costing").delete().eq("id", job.id);
    return { error: fpError.message };
  }

  if (shouldApplyStock(normalizedStatus)) {
    const materialLines: StockLine[] = data.items.map((i) => ({
      partId: i.part_id!,
      cabangId: i.source_cabang_id || undefined,
      customerId: i.source_customer_id || undefined,
      qty: i.qty,
      label: i.part_number || i.part_name || "-",
    }));
    const finishPartLines: StockLine[] = data.finish_parts.map((fp) => ({
      partId: fp.part_id,
      cabangId: fp.cabang_id || undefined,
      customerId: fp.customer_id || undefined,
      qty: fp.qty,
      label: fp.part_number || fp.part_name || "-",
    }));

    const applyResult = await applyJobCostingStock(supabase, {
      jobKode: data.job_kode,
      userId: user.id,
      materialLines,
      finishPartLines,
    });
    if (!applyResult.success) {
      await supabase.from("job_costing").delete().eq("id", job.id);
      return { error: applyResult.error };
    }

    const { error: markErr } = await supabase
      .from("job_costing")
      .update({ stock_applied_at: new Date().toISOString() })
      .eq("id", job.id);
    if (markErr) {
      await reverseJobCostingStock(supabase, {
        jobKode: data.job_kode,
        userId: user.id,
        materialLines,
        finishPartLines,
      });
      await supabase.from("job_costing").delete().eq("id", job.id);
      return { error: `Gagal menandai status stok: ${markErr.message}` };
    }

    const mrItemIds = data.finish_parts
      .map((fp) => fp.mr_item_id)
      .filter((id): id is number => Boolean(id));
    if (mrItemIds.length > 0) {
      await recomputeMrItemsFulfillment(supabase, mrItemIds);
      revalidatePath("/mr");
    }
  }

  revalidatePath("/job-costing");
  revalidatePath("/stock");
  revalidatePath("/po");
  return { success: true, data: job };
}

// Derivasi StockLine[] (bahan + finish part) dari row job_costing yang sudah
// di-join dengan job_costing_items/job_costing_finish_parts -- dipakai baik
// oleh updateJobCostingStatus maupun deleteJobCosting supaya definisi "apa
// yang harus di-reverse" selalu konsisten di kedua alur.
function deriveStockLinesFromJob(job: {
  finish_part_id?: number | null;
  finish_part_cabang_id?: number | null;
  qty_finish_part?: number | null;
  finish_part?: string | null;
  job_costing_items?: unknown;
  job_costing_finish_parts?: unknown;
}): { materialLines: StockLine[]; finishPartLines: StockLine[] } {
  const materialLines: StockLine[] = ((job.job_costing_items as any[]) ?? [])
    .filter((i) => i.part_id && (i.source_cabang_id || i.source_customer_id))
    .map((i) => ({
      partId: i.part_id,
      cabangId: i.source_cabang_id || undefined,
      customerId: i.source_customer_id || undefined,
      qty: Number(i.qty),
      label: i.part_number || i.part_name || "-",
    }));

  let finishPartLines: StockLine[] = (
    (job.job_costing_finish_parts as any[]) ?? []
  )
    .filter((f) => f.part_id && (f.cabang_id || f.customer_id))
    .map((f) => ({
      partId: f.part_id,
      cabangId: f.cabang_id || undefined,
      customerId: f.customer_id || undefined,
      qty: Number(f.qty),
      label: f.part_number || f.part_name || "-",
    }));

  // Defensive fallback for jobs created during the deploy window before
  // job_costing_finish_parts existed / was backfilled.
  if (
    finishPartLines.length === 0 &&
    job.finish_part_id &&
    job.finish_part_cabang_id
  ) {
    finishPartLines = [
      {
        partId: job.finish_part_id,
        cabangId: job.finish_part_cabang_id,
        qty: Number(job.qty_finish_part) || 1,
        label: job.finish_part || "-",
      },
    ];
  }

  return { materialLines, finishPartLines };
}

const JOB_COSTING_STOCK_SELECT =
  "id, job_kode, status, stock_applied_at, finish_part_id, finish_part_cabang_id, qty_finish_part, finish_part, job_costing_items(id, part_id, part_number, part_name, qty, source_cabang_id, source_customer_id, po_item_id), job_costing_finish_parts(id, part_id, part_number, part_name, qty, cabang_id, customer_id, mr_item_id)";

export async function updateJobCostingStatus(id: number, status: string) {
  const access = await canManageJobCostingStatus();
  if (!access.allowed) return { error: access.error };

  const normalizedNewStatus = toCompletedIfLegacy(status);
  if (
    !["open", "approved", "completed", "rejected"].includes(
      normalizedNewStatus,
    )
  ) {
    return { error: "Status tidak valid." };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Tidak terautentikasi." };

  const { data: job, error: jobErr } = await supabase
    .from("job_costing")
    .select(JOB_COSTING_STOCK_SELECT)
    .eq("id", id)
    .single();
  if (jobErr || !job) {
    return { error: jobErr?.message || "Job Costing tidak ditemukan." };
  }

  const currentStatus = normalizeDocumentStatus(job.status);
  if (currentStatus === normalizedNewStatus) {
    return { error: "Status tidak berubah." };
  }

  const wasApplied = shouldApplyStock(currentStatus);
  const willApply = shouldApplyStock(normalizedNewStatus);

  const { materialLines, finishPartLines } = deriveStockLinesFromJob(job);

  // Job rejected tidak ikut dihitung di kuota item PO / sisa kebutuhan MR --
  // kalau diaktifkan lagi, cek ulang kuotanya (bisa sudah dipakai job lain).
  if (currentStatus === "rejected" && normalizedNewStatus !== "rejected") {
    const poCheck = await validatePoItemMaterials(
      supabase,
      ((job.job_costing_items as any[]) ?? [])
        .filter((i) => i.po_item_id)
        .map((i) => ({ po_item_id: i.po_item_id, part_id: i.part_id, qty: Number(i.qty) })),
      id,
    );
    if ("error" in poCheck) return { error: poCheck.error };
    const mrCheck = await validateFinishPartsToMr(
      supabase,
      ((job.job_costing_finish_parts as any[]) ?? [])
        .filter((f) => f.mr_item_id)
        .map((f) => ({
          mr_item_id: f.mr_item_id,
          part_id: f.part_id,
          qty: Number(f.qty),
          cabang_id: f.customer_id ? null : f.cabang_id,
        })),
      id,
    );
    if ("error" in mrCheck) return { error: mrCheck.error };
  }

  if (!wasApplied && willApply) {
    if (materialLines.length === 0) {
      return {
        error:
          "Job Costing tidak memiliki item bahan untuk diterapkan ke stok.",
      };
    }

    const applyResult = await applyJobCostingStock(supabase, {
      jobKode: job.job_kode,
      userId: user.id,
      materialLines,
      finishPartLines,
    });
    if (!applyResult.success) return { error: applyResult.error };

    const { error: updErr } = await supabase
      .from("job_costing")
      .update({
        status: normalizedNewStatus,
        stock_applied_at: new Date().toISOString(),
      })
      .eq("id", id);
    if (updErr) {
      await reverseJobCostingStock(supabase, {
        jobKode: job.job_kode,
        userId: user.id,
        materialLines,
        finishPartLines,
      });
      return {
        error: `Gagal menyimpan status setelah menerapkan stok: ${updErr.message}`,
      };
    }
  } else if (wasApplied && !willApply) {
    const reverseResult = await reverseJobCostingStock(supabase, {
      jobKode: job.job_kode,
      userId: user.id,
      materialLines,
      finishPartLines,
    });
    if (!reverseResult.success) return { error: reverseResult.error };

    const { error: updErr } = await supabase
      .from("job_costing")
      .update({ status: normalizedNewStatus, stock_applied_at: null })
      .eq("id", id);
    if (updErr) {
      await applyJobCostingStock(supabase, {
        jobKode: job.job_kode,
        userId: user.id,
        materialLines,
        finishPartLines,
      });
      return {
        error: `Gagal menyimpan status setelah membatalkan penerapan stok: ${updErr.message}`,
      };
    }
  } else {
    const { error: updErr } = await supabase
      .from("job_costing")
      .update({ status: normalizedNewStatus })
      .eq("id", id);
    if (updErr) return { error: updErr.message };
  }

  if (wasApplied !== willApply) {
    const mrItemIds = finishPartMrItemIds(job);
    if (mrItemIds.length > 0) {
      await recomputeMrItemsFulfillment(supabase, mrItemIds);
      revalidatePath("/mr");
    }
  }

  revalidatePath("/job-costing");
  revalidatePath("/stock");
  revalidatePath("/po");
  return { success: true };
}

/**
 * Hapus Job Costing secara permanen. Kalau stok job ini sudah diterapkan
 * (status pernah approved/completed, ditandai `stock_applied_at`), stok
 * di-reverse dulu (bahan dikembalikan, finish part dikurangi lagi) SEBELUM
 * row dihapus -- pakai helper yang sama dengan alur reject di
 * updateJobCostingStatus, supaya qty kembali seperti semula. Kalau reverse
 * gagal (mis. finish part sudah kepakai proses lain), penghapusan diblok
 * dan job tetap utuh -- bukan dihapus dengan stok yang salah.
 */
export async function deleteJobCosting(id: number) {
  const access = await canManageJobCostingStatus();
  if (!access.allowed) return { error: access.error };

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Tidak terautentikasi." };

  const { data: job, error: jobErr } = await supabase
    .from("job_costing")
    .select(JOB_COSTING_STOCK_SELECT)
    .eq("id", id)
    .single();
  if (jobErr || !job) {
    return { error: jobErr?.message || "Job Costing tidak ditemukan." };
  }

  const { materialLines, finishPartLines } = deriveStockLinesFromJob(job);

  if (job.stock_applied_at) {
    const reverseResult = await reverseJobCostingStock(supabase, {
      jobKode: job.job_kode,
      userId: user.id,
      materialLines,
      finishPartLines,
    });
    if (!reverseResult.success) return { error: reverseResult.error };
  }

  const { error: delErr } = await supabase
    .from("job_costing")
    .delete()
    .eq("id", id);
  if (delErr) {
    if (job.stock_applied_at) {
      // Jangan biarkan stok yang sudah di-reverse "hilang" dari sistem kalau
      // delete-nya sendiri gagal -- terapkan ulang supaya konsisten dengan
      // job yang masih ada.
      await applyJobCostingStock(supabase, {
        jobKode: job.job_kode,
        userId: user.id,
        materialLines,
        finishPartLines,
      });
    }
    return { error: delErr.message };
  }

  if (job.stock_applied_at) {
    const mrItemIds = finishPartMrItemIds(job);
    if (mrItemIds.length > 0) {
      await recomputeMrItemsFulfillment(supabase, mrItemIds);
      revalidatePath("/mr");
    }
  }

  revalidatePath("/job-costing");
  revalidatePath("/stock");
  revalidatePath("/po");
  return { success: true };
}

export async function addJobCostingItem(
  jobId: number,
  item: {
    part_id?: number | null;
    part_number?: string;
    part_name?: string;
    description: string;
    qty: number;
    unit: string;
    unit_price: number;
    po_id?: number | null;
    notes?: string;
  },
) {
  const access = await canManageJobCostingItems(jobId);
  if (!access.allowed) return { error: access.error };

  const supabase = await createClient();
  const { error } = await supabase.from("job_costing_items").insert({
    job_id: jobId,
    ...item,
    po_id: item.po_id || null,
    notes: item.notes || null,
  });
  if (error) return { error: error.message };

  // Recalculate total_cost
  const { data: items } = await supabase
    .from("job_costing_items")
    .select("qty, unit_price")
    .eq("job_id", jobId);
  const total = (items ?? []).reduce((s, i) => s + i.qty * i.unit_price, 0);
  await supabase
    .from("job_costing")
    .update({ total_cost: total })
    .eq("id", jobId);

  revalidatePath("/job-costing");
  return { success: true };
}

export async function deleteJobCostingItem(itemId: number, jobId: number) {
  const access = await canManageJobCostingItems(jobId);
  if (!access.allowed) return { error: access.error };

  const supabase = await createClient();
  const { error } = await supabase
    .from("job_costing_items")
    .delete()
    .eq("id", itemId);
  if (error) return { error: error.message };

  // Recalculate total_cost
  const { data: items } = await supabase
    .from("job_costing_items")
    .select("qty, unit_price")
    .eq("job_id", jobId);
  const total = (items ?? []).reduce((s, i) => s + i.qty * i.unit_price, 0);
  await supabase
    .from("job_costing")
    .update({ total_cost: total })
    .eq("id", jobId);

  revalidatePath("/job-costing");
  return { success: true };
}

export async function generateJobKode(cabangKode: string) {
  const supabase = await createClient();
  const year = new Date().getFullYear();
  const month = String(new Date().getMonth() + 1).padStart(2, "0");
  const prefix = `JC/${cabangKode}/${year}/${month}/`;

  const { data } = await supabase
    .from("job_costing")
    .select("job_kode")
    .ilike("job_kode", `${prefix}%`)
    .order("job_kode", { ascending: false })
    .limit(1)
    .maybeSingle();

  let seq = 1;
  if (data?.job_kode) {
    const parts = data.job_kode.split("/");
    seq = parseInt(parts[parts.length - 1] || "0") + 1;
  }
  return `${prefix}${String(seq).padStart(3, "0")}`;
}

/**
 * SPB (Surat Perintah Bayar) SERVICES
 */
export async function getSPBList() {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("spb")
    .select("*, po:pos(po_kode, vendor:vendors(vendor_name))")
    .order("created_at", { ascending: false });

  if (error) {
    console.error("Error fetching SPB:", error);
    return [];
  }
  return data;
}

export async function createSPB(data: {
  spb_kode: string;
  po_id: number;
  total_amount: number;
}) {
  const supabase = await createClient();
  const { data: spb, error } = await supabase
    .from("spb")
    .insert([
      {
        spb_kode: data.spb_kode,
        po_id: data.po_id,
        total_amount: data.total_amount,
        status: "open",
      },
    ])
    .select()
    .single();

  if (error) return { error: error.message };

  revalidatePath("/(With Sidebar)/finance");
  return { success: true, data: spb };
}
