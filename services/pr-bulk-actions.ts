"use server";

// Aksi massal Purchase Request dari list PR (khusus moderator):
//  - Edit jalur approval massal: tahap pembuat dipertahankan, tahap setelahnya
//    diganti dan approval diulang (hanya PR open).
//  - Status Accurate massal (Sudah / Belum input).
//  - Tanggal PR massal.
// Plus Edit No PR (per dokumen) lewat RPC rename_pr_kode.
// Setiap PR yang berubah tercatat di moderator_edit_logs (doc_type 'pr').

import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { notifyApprovers } from "@/services/notification-actions";

type Supabase = Awaited<ReturnType<typeof createClient>>;

export type BulkPrResult = {
  id: number;
  pr_kode: string;
  ok: boolean;
  // Apa yang berubah, atau alasan gagal/dilewati.
  message: string;
};

export type BulkPrApprovalStep = {
  userid: string;
  approval_role: "menyetujui" | "mengetahui";
};

type BulkPrResponse = { error: string } | { success: true; results: BulkPrResult[] };

const MAX_BULK = 500;
const IN_CHUNK = 200;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

async function requireModerator(supabase: Supabase) {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Session expired." } as const;
  const { data: roleRows } = await supabase
    .from("user_roles")
    .select("roles(name)")
    .eq("user_id", user.id);
  const isModerator = (roleRows || []).some((r: any) => r?.roles?.name === "moderator");
  if (!isModerator) return { error: "Hanya moderator yang dapat melakukan aksi ini pada PR." } as const;
  const { data: myProfile } = await supabase
    .from("profiles")
    .select("nama")
    .eq("id", user.id)
    .single();
  return { user, userNama: (myProfile?.nama as string) || user.email || "-" } as const;
}

function normalizeIds(ids: number[]) {
  return Array.from(new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
}

function validateIds(ids: number[]): string | null {
  if (ids.length === 0) return "Pilih minimal satu PR.";
  if (ids.length > MAX_BULK) return `Maksimal ${MAX_BULK} PR per aksi massal.`;
  return null;
}

async function fetchPrs(supabase: Supabase, ids: number[], columns: string) {
  const rows: any[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { data, error } = await supabase
      .from("prs")
      .select(columns)
      .in("id", ids.slice(i, i + IN_CHUNK));
    if (error) return { rows, error: error.message };
    rows.push(...(data || []));
  }
  return { rows };
}

async function insertBulkLogs(supabase: Supabase, logs: any[], tag: string) {
  if (logs.length === 0) return;
  const { error } = await supabase.from("moderator_edit_logs").insert(logs);
  if (error) console.error(`${tag} log:`, error.message);
}

function revalidatePrs(ids: number[]) {
  revalidatePath("/pr");
  for (const id of ids) revalidatePath(`/pr/${id}`);
}

// ============================================================
// EDIT JALUR APPROVAL MASSAL
// ============================================================

// Tahap pembuat (Requester) di awal jalur dipertahankan apa adanya (TTD &
// waktu tanda tangannya tetap).
function splitPrRequesterStep(approvals: any[], picId: string | null) {
  const first = approvals[0];
  const isRequester =
    !!first &&
    (first.type === "Requester" ||
      first.role === "Requester" ||
      (!!picId && (first.userid ?? first.user_id) === picId));
  return { head: isRequester ? [first] : [], rest: isRequester ? approvals.slice(1) : approvals };
}

const stepRole = (a: any) =>
  a.approval_role === "mengetahui" || a.level === "mengetahui" ? "mengetahui" : "menyetujui";

/**
 * Ganti jalur approval banyak PR sekaligus (moderator). Tahap pembuat tetap;
 * tahap setelahnya diganti jalur baru dan SEMUA kembali pending (approval
 * diulang), approver pertama dinotifikasi. Hanya PR yang masih menunggu
 * approval (status open) -- selain itu pakai Moderator Edit per dokumen.
 */
export async function bulkUpdatePRApprovals(
  prIds: number[],
  payload: { approvals: BulkPrApprovalStep[]; reason?: string },
): Promise<BulkPrResponse> {
  const supabase = await createClient();
  const auth = await requireModerator(supabase);
  if ("error" in auth) return { error: auth.error as string };

  const ids = normalizeIds(prIds);
  const idErr = validateIds(ids);
  if (idErr) return { error: idErr };

  const steps = payload.approvals || [];
  if (steps.length === 0) return { error: "Jalur approval minimal 1 tahap (selain pembuat)." };
  for (const step of steps) {
    if (!step?.userid) return { error: "Setiap tahap approval harus punya approver yang dipilih." };
    if (!["menyetujui", "mengetahui"].includes(step.approval_role))
      return { error: "Role approval tidak valid." };
  }

  const targetUids = Array.from(new Set(steps.map((s) => s.userid)));
  const { data: targetProfiles } = await supabase
    .from("profiles")
    .select("id, nama, email, is_active")
    .in("id", targetUids);
  const profileById = new Map((targetProfiles || []).map((p: any) => [p.id, p]));
  for (const uid of targetUids) {
    const p = profileById.get(uid);
    if (!p) return { error: "User yang dipilih tidak ditemukan." };
    if (p.is_active === false) return { error: `User ${p.nama} sudah tidak aktif.` };
  }

  const { rows, error } = await fetchPrs(supabase, ids, "id, pr_kode, pr_status, pr_pic_id, approvals");
  if (error) return { error };

  const reason = payload.reason?.trim() || "";
  const newPathKey = steps.map((s) => `${s.userid}:${s.approval_role}`).join("|");
  const newPathNames = steps.map((s) => profileById.get(s.userid)?.nama || "?").join(" → ");

  const byId = new Map(rows.map((r: any) => [Number(r.id), r]));
  const batchId = crypto.randomUUID();
  const results: BulkPrResult[] = [];
  const logs: any[] = [];
  const toNotify: { id: number; pr_kode: string; approvals: any[] }[] = [];

  for (const id of ids) {
    const pr = byId.get(id);
    if (!pr) {
      results.push({ id, pr_kode: `#${id}`, ok: false, message: "PR tidak ditemukan." });
      continue;
    }
    if (pr.pr_status !== "open") {
      results.push({
        id,
        pr_kode: pr.pr_kode,
        ok: false,
        message: `Dilewati: status ${pr.pr_status}, hanya PR yang menunggu approval`,
      });
      continue;
    }

    const current: any[] = Array.isArray(pr.approvals) ? pr.approvals : [];
    const { head, rest } = splitPrRequesterStep(current, pr.pr_pic_id ?? null);
    const currentKey = rest.map((a: any) => `${a.userid ?? a.user_id}:${stepRole(a)}`).join("|");
    if (currentKey === newPathKey && rest.every((a: any) => a.status === "pending")) {
      results.push({ id, pr_kode: pr.pr_kode, ok: true, message: "Tidak ada perubahan (sudah sama)" });
      continue;
    }

    // Bentuk step sama dengan yang disimpan Moderator Edit PR.
    const newRest = steps.map((s) => {
      const p = profileById.get(s.userid);
      return {
        userid: s.userid,
        nama: p?.nama ?? "",
        email: p?.email ?? null,
        approval_role: s.approval_role,
        status: "pending",
        processed_at: null,
        signature_url: null,
        notes: null,
        snapshot: null,
      };
    });
    const newApprovals = [...head, ...newRest];

    // Claim kondisional supaya tidak bentrok dengan approve yang berjalan
    // bersamaan.
    const { data: updated, error: updErr } = await supabase
      .from("prs")
      .update({ approvals: newApprovals, updated_at: new Date().toISOString() } as any)
      .eq("id", id)
      .eq("pr_status", "open")
      .select("id");
    if (updErr) {
      results.push({ id, pr_kode: pr.pr_kode, ok: false, message: updErr.message });
      continue;
    }
    if (!updated || updated.length === 0) {
      results.push({
        id,
        pr_kode: pr.pr_kode,
        ok: false,
        message: "Baru saja diproses oleh request lain. Muat ulang lalu coba lagi.",
      });
      continue;
    }

    results.push({
      id,
      pr_kode: pr.pr_kode,
      ok: true,
      message: "Jalur approval diubah (approval diulang, status pending)",
    });
    logs.push({
      doc_type: "pr",
      doc_id: id,
      user_id: auth.user.id,
      user_nama: auth.userNama,
      summary:
        `Edit massal: jalur approval (${newPathNames}), approval diulang` +
        (reason ? `. Alasan: ${reason}` : ""),
      changes: {
        reason: reason || null,
        bulk: true,
        bulk_action: "approval",
        batch_id: batchId,
        before: { approvals: pr.approvals },
        after: { approvals: newApprovals },
      },
    });
    toNotify.push({ id, pr_kode: pr.pr_kode, approvals: newApprovals });
  }

  await insertBulkLogs(supabase, logs, "bulkUpdatePRApprovals");

  // notifyApprovers hanya mengirim ke pemilik tahap pending pertama.
  await Promise.all(
    toNotify.map((n) =>
      notifyApprovers(n.approvals, "PR", n.id, n.pr_kode, `/pr/${n.id}`).catch(console.error),
    ),
  );

  revalidatePrs(toNotify.map((n) => n.id));
  return { success: true, results };
}

// ============================================================
// STATUS ACCURATE MASSAL
// ============================================================

/** Tandai banyak PR sudah/belum diinput ke Accurate (moderator). */
export async function bulkUpdatePRAccurate(
  prIds: number[],
  payload: { accurate: boolean; reason?: string },
): Promise<BulkPrResponse> {
  const supabase = await createClient();
  const auth = await requireModerator(supabase);
  if ("error" in auth) return { error: auth.error as string };

  const ids = normalizeIds(prIds);
  const idErr = validateIds(ids);
  if (idErr) return { error: idErr };
  if (typeof payload.accurate !== "boolean") return { error: "Status Accurate tidak valid." };
  const reason = payload.reason?.trim() || "";
  const label = (v: boolean) => (v ? "Sudah" : "Belum");

  const { rows, error } = await fetchPrs(supabase, ids, "id, pr_kode, accurate");
  if (error) return { error };
  const byId = new Map(rows.map((r: any) => [Number(r.id), r]));

  const batchId = crypto.randomUUID();
  const results: BulkPrResult[] = [];
  const logs: any[] = [];
  const toUpdate: number[] = [];

  for (const id of ids) {
    const pr = byId.get(id);
    if (!pr) {
      results.push({ id, pr_kode: `#${id}`, ok: false, message: "PR tidak ditemukan." });
      continue;
    }
    if (!!pr.accurate === payload.accurate) {
      results.push({ id, pr_kode: pr.pr_kode, ok: true, message: "Tidak ada perubahan (sudah sama)" });
      continue;
    }
    toUpdate.push(id);
  }

  // Satu flag sederhana tanpa efek samping -- cukup update per chunk.
  const updatedIds = new Set<number>();
  for (let i = 0; i < toUpdate.length; i += IN_CHUNK) {
    const chunk = toUpdate.slice(i, i + IN_CHUNK);
    const { data, error: updErr } = await supabase
      .from("prs")
      .update({ accurate: payload.accurate, updated_at: new Date().toISOString() } as any)
      .in("id", chunk)
      .select("id");
    if (updErr) {
      for (const id of chunk)
        results.push({ id, pr_kode: byId.get(id)?.pr_kode, ok: false, message: updErr.message });
      continue;
    }
    for (const r of data || []) updatedIds.add(Number(r.id));
  }

  for (const id of toUpdate) {
    const pr = byId.get(id);
    if (results.some((r) => r.id === id)) continue;
    if (!updatedIds.has(id)) {
      results.push({ id, pr_kode: pr.pr_kode, ok: false, message: "Gagal diperbarui. Muat ulang lalu coba lagi." });
      continue;
    }
    results.push({
      id,
      pr_kode: pr.pr_kode,
      ok: true,
      message: `Accurate ${label(!!pr.accurate)} → ${label(payload.accurate)}`,
    });
    logs.push({
      doc_type: "pr",
      doc_id: id,
      user_id: auth.user.id,
      user_nama: auth.userNama,
      summary:
        `Edit massal: Accurate ${label(!!pr.accurate)} → ${label(payload.accurate)}` +
        (reason ? `. Alasan: ${reason}` : ""),
      changes: {
        reason: reason || null,
        bulk: true,
        bulk_action: "accurate",
        batch_id: batchId,
        before: { accurate: !!pr.accurate },
        after: { accurate: payload.accurate },
      },
    });
  }

  await insertBulkLogs(supabase, logs, "bulkUpdatePRAccurate");
  revalidatePrs(Array.from(updatedIds));
  return { success: true, results: sortLike(ids, results) };
}

// ============================================================
// TANGGAL PR MASSAL
// ============================================================

/** Ubah tanggal dokumen banyak PR sekaligus (moderator). Alasan wajib. */
export async function bulkUpdatePRTanggal(
  prIds: number[],
  payload: { tanggal: string; reason: string },
): Promise<BulkPrResponse> {
  const supabase = await createClient();
  const auth = await requireModerator(supabase);
  if ("error" in auth) return { error: auth.error as string };

  const ids = normalizeIds(prIds);
  const idErr = validateIds(ids);
  if (idErr) return { error: idErr };
  if (!YMD.test(payload.tanggal || "")) return { error: "Tanggal PR tidak valid." };
  const reason = (payload.reason || "").trim();
  if (!reason) return { error: "Alasan wajib diisi." };

  const { rows, error } = await fetchPrs(supabase, ids, "id, pr_kode, pr_tanggal");
  if (error) return { error };
  const byId = new Map(rows.map((r: any) => [Number(r.id), r]));

  const batchId = crypto.randomUUID();
  const results: BulkPrResult[] = [];
  const logs: any[] = [];
  const touched: number[] = [];

  for (const id of ids) {
    const pr = byId.get(id);
    if (!pr) {
      results.push({ id, pr_kode: `#${id}`, ok: false, message: "PR tidak ditemukan." });
      continue;
    }
    const before = pr.pr_tanggal ? String(pr.pr_tanggal).slice(0, 10) : null;
    if (before === payload.tanggal) {
      results.push({ id, pr_kode: pr.pr_kode, ok: true, message: "Tidak ada perubahan (sudah sama)" });
      continue;
    }
    const { data: updated, error: updErr } = await supabase
      .from("prs")
      .update({ pr_tanggal: payload.tanggal, updated_at: new Date().toISOString() } as any)
      .eq("id", id)
      .select("id");
    if (updErr || !updated || updated.length === 0) {
      results.push({
        id,
        pr_kode: pr.pr_kode,
        ok: false,
        message: updErr?.message || "Gagal diperbarui. Muat ulang lalu coba lagi.",
      });
      continue;
    }
    results.push({ id, pr_kode: pr.pr_kode, ok: true, message: `Tanggal ${before || "-"} → ${payload.tanggal}` });
    touched.push(id);
    logs.push({
      doc_type: "pr",
      doc_id: id,
      user_id: auth.user.id,
      user_nama: auth.userNama,
      summary: `Edit massal: tanggal PR ${before || "-"} → ${payload.tanggal}. Alasan: ${reason}`,
      changes: {
        reason,
        bulk: true,
        bulk_action: "tanggal",
        batch_id: batchId,
        before: { pr_tanggal: before },
        after: { pr_tanggal: payload.tanggal },
      },
    });
  }

  await insertBulkLogs(supabase, logs, "bulkUpdatePRTanggal");
  revalidatePrs(touched);
  return { success: true, results };
}

function sortLike(ids: number[], results: BulkPrResult[]) {
  const order = new Map(ids.map((id, i) => [id, i]));
  return [...results].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

// ============================================================
// EDIT NO PR
// ============================================================

/**
 * Ganti No PR (pr_kode) satu dokumen (moderator). Dokumen lain membaca kode
 * lewat FK pr_id jadi otomatis ikut; snapshot teks di notifikasi disinkronkan
 * oleh RPC rename_pr_kode, yang juga mencatat riwayat moderator.
 */
export async function renamePrKode(
  prId: number,
  newKode: string,
  reason: string,
): Promise<{ error: string } | { success: true; changed: boolean; old_kode: string; new_kode: string }> {
  const supabase = await createClient();
  const auth = await requireModerator(supabase);
  if ("error" in auth) return { error: auth.error as string };

  const kode = (newKode || "").trim();
  if (!kode) return { error: "No PR baru wajib diisi." };
  if (!(reason || "").trim()) return { error: "Alasan wajib diisi." };

  const { data, error } = await supabase.rpc("rename_pr_kode" as any, {
    p_pr_id: prId,
    p_new_kode: kode,
    p_reason: reason.trim(),
  } as any);
  if (error) return { error: error.message };

  const res = (data || {}) as { changed?: boolean; old_kode?: string; new_kode?: string };
  revalidatePath("/pr");
  revalidatePath(`/pr/${prId}`);
  revalidatePath("/po");
  return {
    success: true,
    changed: !!res.changed,
    old_kode: res.old_kode || "",
    new_kode: res.new_kode || kode,
  };
}

// ============================================================
// RIWAYAT AKSI MASSAL
// ============================================================

export type BulkPrHistoryBatch = {
  key: string;
  action: string;
  user_nama: string;
  created_at: string;
  reason: string | null;
  items: { id: number; pr_kode: string; summary: string }[];
};

/** Riwayat aksi massal PR terbaru, dikelompokkan per batch (moderator). */
export async function getBulkPrHistory(
  limit = 30,
): Promise<{ error: string } | { success: true; batches: BulkPrHistoryBatch[] }> {
  const supabase = await createClient();
  const auth = await requireModerator(supabase);
  if ("error" in auth) return { error: auth.error as string };

  const { data, error } = await supabase
    .from("moderator_edit_logs")
    .select("id, doc_id, user_id, user_nama, summary, changes, created_at")
    .eq("doc_type", "pr")
    .eq("changes->>bulk", "true")
    .order("created_at", { ascending: false })
    .limit(1500);
  if (error) return { error: error.message };

  const rows = data || [];
  const prIds = Array.from(new Set(rows.map((r: any) => Number(r.doc_id))));
  const kodeById = new Map<number, string>();
  for (let i = 0; i < prIds.length; i += IN_CHUNK) {
    const { data: p } = await supabase
      .from("prs")
      .select("id, pr_kode")
      .in("id", prIds.slice(i, i + IN_CHUNK));
    for (const r of p || []) kodeById.set(Number(r.id), r.pr_kode);
  }

  const batches = new Map<string, BulkPrHistoryBatch>();
  for (const r of rows as any[]) {
    const ch = r.changes || {};
    const key = ch.batch_id || `${r.user_id}|${String(r.created_at).slice(0, 16)}`;
    let b = batches.get(key);
    if (!b) {
      if (batches.size >= limit) continue;
      b = {
        key,
        action: ch.bulk_action || "-",
        user_nama: r.user_nama || "-",
        created_at: r.created_at,
        reason: ch.reason ?? null,
        items: [],
      };
      batches.set(key, b);
    }
    b.items.push({
      id: Number(r.doc_id),
      pr_kode: kodeById.get(Number(r.doc_id)) || `#${r.doc_id}`,
      summary: r.summary,
    });
  }
  return { success: true, batches: Array.from(batches.values()) };
}
