"use client";

import React, { useEffect, useState } from "react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { createClient } from "@/lib/supabase/client";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Loader2,
  PackageCheck,
  User,
  Building2,
  Calendar,
  Package,
  ShoppingCart,
  ClipboardList,
  CheckCircle2,
  Clock,
  XCircle,
  ShieldCheck,
  ShieldAlert,
  Trash2,
  Save,
  RotateCcw,
  FilePenLine,
  History,
} from "lucide-react";
import Link from "next/link";
import { Separator } from "@/components/ui/separator";
import { cn, formatDate, formatDateTime } from "@/lib/utils";
import { toast } from "@/lib/toast";
import {
  approveReceive,
  getReceiveRevisions,
  rejectReceive,
} from "@/services/procurement-actions";
import {
  moderatorEditReceive,
  ModeratorApprovalStep,
} from "@/services/moderator-edit-actions";
import { ApprovalFlowEditor } from "@/components/moderator/approval-flow-editor";
import { ModeratorEditLogPanel } from "@/components/moderator/moderator-edit-log-panel";
import { CascadeDeleteDialog } from "@/components/moderator/cascade-delete-dialog";
import { MRSignatureDialog } from "@/components/mr/mr-signature-dialog";
import { StatusBadge } from "@/components/status-badge";
import { getSessionUser } from "@/lib/supabase/session-user";

interface ReceiveDetailSheetProps {
  receiveId: number | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ReceiveDetailSheet({
  receiveId,
  open,
  onOpenChange,
}: ReceiveDetailSheetProps) {
  const supabase = createClient();
  const [loading, setLoading] = useState(false);
  const [receive, setReceive] = useState<any>(null);
  const [items, setItems] = useState<any[]>([]);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [approvalSubmitting, setApprovalSubmitting] = useState(false);
  const [signatureDialogOpen, setSignatureDialogOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<
    "approve" | "reject" | null
  >(null);
  const [rejectionReason, setRejectionReason] = useState("");

  // Moderator Edit state — edit bebas header (tanggal/PIC/keterangan), qty
  // item (selama belum completed), dan jalur/status approval, di luar giliran
  // approval normal. Lihat catatan lengkap di moderatorEditReceive.
  const [isModerator, setIsModerator] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [revisions, setRevisions] = useState<any[]>([]);
  const [modEditMode, setModEditMode] = useState(false);
  const [modSaving, setModSaving] = useState(false);
  const [modTanggal, setModTanggal] = useState("");
  const [modPic, setModPic] = useState("");
  const [modKeterangan, setModKeterangan] = useState("");
  const [modApprovals, setModApprovals] = useState<ModeratorApprovalStep[]>([]);
  const [modItemsList, setModItemsList] = useState<
    { id: number; part_number: string; qty: number }[]
  >([]);
  const [modDeletedItemIds, setModDeletedItemIds] = useState<number[]>([]);
  const [modRejectionReason, setModRejectionReason] = useState("");
  const [modLogRefreshKey, setModLogRefreshKey] = useState(0);

  useEffect(() => {
    if (open && receiveId) {
      fetchCurrentUser();
      fetchDetail(receiveId);
    } else if (!open) {
      setReceive(null);
      setItems([]);
      setRevisions([]);
      setPendingAction(null);
      setRejectionReason("");
      setModEditMode(false);
    }
  }, [open, receiveId]);

  const fetchCurrentUser = async () => {
    const {
      data: { user },
    } = await getSessionUser(supabase);
    if (!user) {
      setCurrentUser(null);
      setIsModerator(false);
      setIsAdmin(false);
      return;
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("id, nama, email, roles:user_roles(roles(name,label))")
      .eq("id", user.id)
      .single();

    setCurrentUser(profile || { id: user.id });
    const roleNames: string[] = ((profile as any)?.roles || []).map(
      (r: any) => r.roles?.name,
    );
    setIsModerator(roleNames.includes("moderator"));
    setIsAdmin(roleNames.includes("admin"));
  };

  const fetchDetail = async (id: number) => {
    setLoading(true);
    const { data } = await supabase
      .from("receives")
      .select(
        `
          id, ri_kode, ri_tanggal, ri_pic, ri_pic_id, ri_keterangan, ri_status, approvals, rejection_reason, created_at, created_by, ri_revision,
          cabang(id, nama_cabang),
          pos(id, po_kode)
        `,
      )
      .eq("id", id)
      .single();

    if (data) setReceive(data);

    const { data: riItems } = await supabase
      .from("receive_items")
      .select(
        "id, part_number, part_name, satuan, qty, mr_id, part_id, po_item_id, penerima:cabang_penerima_id(nama_cabang), pos(id, po_kode, cabang(nama_cabang), prs(cabang(nama_cabang)))",
      )
      .eq("ri_id", id)
      .order("id");

    setItems(riItems || []);
    setLoading(false);

    const rev = await getReceiveRevisions(id);
    setRevisions(rev.data || []);
  };

  // PO & lokasi diambil dari item (RI bisa multi-PO / multi-gudang). Header RI
  // hanya cadangan untuk RI lama tanpa gudang penerima per item.
  const uniqNames = (names: (string | null | undefined)[], fallback?: string | null) => {
    const found = Array.from(new Set(names.filter((n): n is string => Boolean(n))));
    return found.length ? found : [fallback || "-"];
  };
  const poKodes = uniqNames(items.map((i) => i.pos?.po_kode), receive?.pos?.po_kode);
  const lokasiSumber = uniqNames(
    items.map((i) => i.pos?.prs?.cabang?.nama_cabang || i.pos?.cabang?.nama_cabang),
    receive?.cabang?.nama_cabang,
  );
  const lokasiDiterima = uniqNames(
    items.map((i) => i.penerima?.nama_cabang),
    receive?.cabang?.nama_cabang,
  );

  const totalQty = items.reduce((sum, i) => sum + (i.qty || 0), 0);
  const approvals: any[] = receive?.approvals ?? [];
  const nextPendingApproval = approvals.find(
    (a: any) => a.status === "pending",
  );
  const isMyTurn =
    Boolean(currentUser?.id) &&
    Boolean(nextPendingApproval) &&
    nextPendingApproval.userid === currentUser.id;

  // Revisi RI ditolak: pembuat, PIC, atau moderator/admin (dicek ulang di server).
  const canRevise =
    receive?.ri_status === "rejected" &&
    Boolean(currentUser?.id) &&
    (currentUser.id === receive?.created_by ||
      currentUser.id === receive?.ri_pic_id ||
      isModerator ||
      isAdmin);

  const openApproveFlow = () => {
    setPendingAction("approve");
    setSignatureDialogOpen(true);
  };

  const openRejectFlow = () => {
    if (!rejectionReason.trim()) {
      toast.error("Alasan penolakan wajib diisi");
      return;
    }
    setPendingAction("reject");
    setSignatureDialogOpen(true);
  };

  const handleConfirmSignature = async (signature: {
    id: string;
    image_url: string;
    label: string;
  }) => {
    if (!receiveId || !pendingAction) return;

    setApprovalSubmitting(true);
    try {
      if (pendingAction === "approve") {
        const result = await approveReceive(receiveId, signature.image_url);
        if (!result?.success) {
          toast.error(('error' in result && result.error) || "Gagal menyetujui receive");
        } else {
          const isAllDone = "isAllDone" in result && result.isAllDone;
          toast.success(
            isAllDone ? "Receive completed" : "Approval receive berhasil",
          );
          fetchDetail(receiveId);
        }
      } else {
        const result = await rejectReceive(
          receiveId,
          rejectionReason.trim(),
          signature.image_url,
        );
        if (!result?.success) {
          toast.error(result?.error || "Gagal menolak receive");
        } else {
          toast.success("Receive ditolak");
          fetchDetail(receiveId);
          setRejectionReason("");
        }
      }
    } finally {
      setApprovalSubmitting(false);
      setPendingAction(null);
    }
  };

  const normalizeApprovalStep = (a: any): ModeratorApprovalStep => ({
    userid: a.userid || a.user_id || "",
    nama: a.nama || "",
    email: a.email || "",
    approval_role:
      a.approval_role === "mengetahui" || a.level === "mengetahui"
        ? "mengetahui"
        : "menyetujui",
    status: a.status || "pending",
    processed_at: a.processed_at ?? null,
    signature_url: a.signature_url ?? null,
    notes: a.notes ?? null,
    snapshot: a.snapshot ?? null,
  });

  const enterModEditMode = () => {
    setModTanggal(receive?.ri_tanggal ? String(receive.ri_tanggal).slice(0, 10) : "");
    setModPic(receive?.ri_pic || "");
    setModKeterangan(receive?.ri_keterangan || "");
    setModItemsList(items.map((i) => ({ id: i.id, part_number: i.part_number, qty: i.qty })));
    setModDeletedItemIds([]);
    setModApprovals(approvals.map(normalizeApprovalStep));
    setModRejectionReason(receive?.rejection_reason || "");
    setModEditMode(true);
  };

  const modDeleteItem = (id: number) => {
    setModDeletedItemIds((prev) => [...prev, id]);
    setModItemsList((prev) => prev.filter((i) => i.id !== id));
  };

  const modUpdateItemQty = (id: number, qty: number) => {
    setModItemsList((prev) => prev.map((i) => (i.id === id ? { ...i, qty } : i)));
  };

  // Downgrade-lock: receive yang sudah completed (stok & qty_received sudah
  // diposting) tidak boleh status approval-nya diturunkan dari 'completed',
  // dan item-nya tidak boleh diedit lagi.
  const modItemsLocked = receive?.ri_status === "completed";
  const modWillBeCompleted =
    modApprovals.length > 0 && modApprovals.every((a) => a.status === "approved");
  const modDowngradeLocked = modItemsLocked;
  const modBlockedDowngrade = modEditMode && modDowngradeLocked && !modWillBeCompleted;
  const modWillReject = modApprovals.some((a) => a.status === "rejected");

  const handleModSaveEdit = async () => {
    if (!receiveId) return;
    if (modApprovals.length === 0) {
      toast.error("Jalur approval tidak boleh kosong.");
      return;
    }
    if (modApprovals.some((a) => !a.userid || !a.nama)) {
      toast.error("Setiap tahap approval harus punya approver yang dipilih.");
      return;
    }
    if (modWillReject && !modRejectionReason.trim()) {
      toast.error("Alasan penolakan wajib diisi karena ada tahap berstatus rejected.");
      return;
    }

    const updatedItems = modItemsList
      .filter((m) => {
        const original = items.find((p) => p.id === m.id);
        return original && original.qty !== m.qty;
      })
      .map((m) => ({ id: m.id, qty: m.qty }));

    setModSaving(true);
    const res = await moderatorEditReceive(Number(receiveId), {
      ri_tanggal: modTanggal || undefined,
      ri_pic: modPic || undefined,
      ri_keterangan: modKeterangan || null,
      updatedItems: updatedItems.length > 0 ? updatedItems : undefined,
      deletedItemIds: modDeletedItemIds.length > 0 ? modDeletedItemIds : undefined,
      approvals: modApprovals,
      rejection_reason: modWillReject ? modRejectionReason.trim() : undefined,
    });
    if (res.error) {
      toast.error(res.error);
      setModSaving(false);
      return;
    }
    toast.success("Moderator Edit berhasil disimpan.");
    setModEditMode(false);
    setModLogRefreshKey((k) => k + 1);
    await fetchDetail(receiveId);
    setModSaving(false);
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full sm:max-w-md p-0 flex flex-col gap-0 border-l border-border overflow-hidden shadow-2xl">
        <SheetHeader className="px-6 pt-6 pb-4 border-b border-border/60 shrink-0">
          <div className="flex items-center justify-between gap-2">
            <SheetTitle className="flex items-center gap-2 text-sm font-black uppercase tracking-wide">
              <PackageCheck className="h-4 w-4 text-primary" />
              Detail Penerimaan Barang
            </SheetTitle>
            {isModerator && !modEditMode && receive && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 gap-1.5 text-[10px] font-bold border-amber-300 text-amber-600 hover:bg-amber-50 shrink-0"
                onClick={enterModEditMode}
              >
                <ShieldAlert className="h-3 w-3" /> Moderator Edit
              </Button>
            )}
            {isModerator && !modEditMode && receive && (
              <CascadeDeleteDialog
                docType="receive"
                docId={Number(receiveId)}
                docLabel={receive.ri_kode}
                triggerLabel="Hapus"
                triggerClassName="h-7 gap-1.5 text-[10px] font-bold"
                onDeleted={() => onOpenChange(false)}
              />
            )}
            {modEditMode && (
              <div className="flex items-center gap-1.5 shrink-0">
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 gap-1.5 text-[10px] font-bold text-muted-foreground"
                  onClick={() => setModEditMode(false)}
                  disabled={modSaving}
                >
                  <RotateCcw className="h-3 w-3" /> Batal
                </Button>
                <Button
                  size="sm"
                  className="h-7 gap-1.5 text-[10px] font-bold bg-amber-500 hover:bg-amber-600 text-white"
                  onClick={handleModSaveEdit}
                  disabled={modSaving || modBlockedDowngrade}
                  title={
                    modBlockedDowngrade
                      ? "Tidak bisa disimpan: status approval akan turun dari 'completed' padahal stok sudah diposting."
                      : undefined
                  }
                >
                  {modSaving ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Save className="h-3 w-3" />
                  )}
                  Simpan
                </Button>
              </div>
            )}
          </div>
          <SheetDescription className="text-[10px] uppercase font-bold">
            Informasi lengkap dokumen Receive Item
          </SheetDescription>
        </SheetHeader>

        {modEditMode && (
          <div className="px-6 pt-4 -mb-2">
            <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 dark:border-amber-800">
              <p className="text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                Mode Moderator Edit aktif — header (tanggal/PIC/keterangan)
                {modItemsLocked ? "" : ", qty item,"} dan jalur/status approval
                bisa diubah bebas, di luar giliran approval normal.
                {modItemsLocked
                  ? " Receive ini sudah completed sehingga item & downgrade status tidak bisa diubah."
                  : ""}{" "}
                Perubahan tercatat di Riwayat Moderator Edit.
              </p>
            </div>
          </div>
        )}

        <div className="flex-1 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center h-48">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : !receive ? (
            <div className="flex flex-col items-center justify-center h-48 gap-2 text-muted-foreground">
              <PackageCheck className="h-8 w-8 opacity-30" />
              <p className="text-xs font-medium">Data tidak ditemukan</p>
            </div>
          ) : (
            <div className="space-y-6 p-6">
              {/* Header Info */}
              <div className="grid grid-cols-2 gap-4">
                {/* Kode RI */}
                <div className="col-span-2 space-y-1.5">
                  <p className="text-[9px] font-black uppercase text-muted-foreground">
                    Kode RI
                  </p>
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-black text-lg text-foreground font-mono uppercase tracking-wide">
                      {receive.ri_kode}
                      {Number(receive.ri_revision) > 0 && (
                        <span className="ml-2 align-middle text-[10px] font-bold text-primary normal-case">
                          Revisi {receive.ri_revision}
                        </span>
                      )}
                    </p>
                    <StatusBadge status={receive.ri_status === "completed" || receive.ri_status === "rejected" ? receive.ri_status : "open"} tone="solid" />
                  </div>
                </div>

                {/* Tanggal */}
                <div className="space-y-1.5">
                  <p className="text-[9px] font-black uppercase text-muted-foreground flex items-center gap-1">
                    <Calendar className="h-3 w-3" /> Tanggal
                  </p>
                  {modEditMode ? (
                    <Input
                      type="date"
                      value={modTanggal}
                      onChange={(e) => setModTanggal(e.target.value)}
                      className="h-8 text-[11px] font-bold"
                    />
                  ) : (
                    <p className="text-sm font-semibold text-foreground">
                      {formatDate(receive.ri_tanggal)}
                    </p>
                  )}
                </div>

                {/* PIC */}
                <div className="space-y-1.5">
                  <p className="text-[9px] font-black uppercase text-muted-foreground flex items-center gap-1">
                    <User className="h-3 w-3" /> PIC / Penerima
                  </p>
                  {modEditMode ? (
                    <Input
                      value={modPic}
                      onChange={(e) => setModPic(e.target.value)}
                      className="h-8 text-[11px] font-bold"
                    />
                  ) : (
                    <p className="text-sm font-semibold text-foreground">
                      {receive.ri_pic || "-"}
                    </p>
                  )}
                </div>

                {/* Lokasi sumber (PO) & lokasi barang mendarat */}
                {[
                  { label: "Lokasi Sumber (PO)", names: lokasiSumber },
                  { label: "Lokasi Diterima", names: lokasiDiterima },
                ].map(({ label, names }) => (
                  <div key={label} className="space-y-1.5">
                    <p className="text-[9px] font-black uppercase text-muted-foreground flex items-center gap-1">
                      <Building2 className="h-3 w-3" /> {label}
                    </p>
                    {names.map((name) => (
                      <p key={name} className="text-sm font-semibold text-foreground">
                        {name}
                      </p>
                    ))}
                  </div>
                ))}

                {/* PO Referensi */}
                <div className="col-span-2 space-y-1.5">
                  <p className="text-[9px] font-black uppercase text-muted-foreground flex items-center gap-1">
                    <ShoppingCart className="h-3 w-3" /> No. Purchase Order
                  </p>
                  {poKodes.map((kode) => (
                    <p key={kode} className="text-sm font-bold text-foreground">
                      {kode}
                    </p>
                  ))}
                </div>

                {/* Keterangan */}
                {(receive.ri_keterangan || modEditMode) && (
                  <div className="col-span-2 space-y-1.5">
                    <p className="text-[9px] font-black uppercase text-muted-foreground flex items-center gap-1">
                      <ClipboardList className="h-3 w-3" /> Keterangan
                    </p>
                    {modEditMode ? (
                      <Textarea
                        value={modKeterangan}
                        onChange={(e) => setModKeterangan(e.target.value)}
                        className="min-h-16 resize-none text-xs"
                      />
                    ) : (
                      <p className="text-sm text-muted-foreground font-medium leading-relaxed">
                        {receive.ri_keterangan}
                      </p>
                    )}
                  </div>
                )}
              </div>

              <Separator />

              {/* Approval */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <p className="text-[10px] font-black uppercase text-muted-foreground flex items-center gap-1.5">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    Alur Approval Receive
                  </p>
                </div>

                {modEditMode ? (
                  <div className="space-y-3">
                    {modDowngradeLocked && (
                      <div
                        className={cn(
                          "rounded-lg border px-3 py-2.5 text-[11px] font-semibold leading-relaxed",
                          modBlockedDowngrade
                            ? "border-destructive/40 bg-destructive/10 text-destructive"
                            : "border-amber-300 bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-400 dark:border-amber-800",
                        )}
                      >
                        {modBlockedDowngrade ? (
                          <>
                            Tidak bisa disimpan: receive ini sudah completed dan
                            stoknya sudah diposting, tapi jalur approval yang
                            Anda atur sekarang membuat status turun dari{" "}
                            <strong>completed</strong>. Kembalikan semua tahap
                            ke approved.
                          </>
                        ) : (
                          <>
                            Receive ini sudah completed. Status approval tidak
                            bisa diturunkan dari <strong>completed</strong>{" "}
                            karena stok sudah diposting.
                          </>
                        )}
                      </div>
                    )}
                    <ApprovalFlowEditor
                      steps={modApprovals}
                      onChange={setModApprovals}
                      templateType="Receive Item"
                      templateCabangId={receive?.cabang?.id ?? null}
                      requesterId={receive?.ri_pic_id ?? null}
                    />
                    {modWillReject && (
                      <div className="space-y-1.5">
                        <Label className="text-[10px] font-bold uppercase text-muted-foreground">
                          Alasan Penolakan
                        </Label>
                        <Textarea
                          value={modRejectionReason}
                          onChange={(e) => setModRejectionReason(e.target.value)}
                          placeholder="Wajib diisi karena ada tahap berstatus rejected..."
                          className="min-h-16 text-xs"
                        />
                      </div>
                    )}
                  </div>
                ) : approvals.length === 0 ? (
                  <div className="rounded-md border border-dashed border-border p-3 text-[10px] font-medium text-muted-foreground">
                    Approval belum terdefinisi pada dokumen ini.
                  </div>
                ) : (
                  <div className="rounded-lg border border-border overflow-hidden">
                    {approvals.map((step: any, idx: number) => (
                      <div
                        key={`${step.userid}-${idx}`}
                        className="flex items-start gap-3 p-3 border-b last:border-b-0"
                      >
                        <div className="pt-0.5">
                          {step.status === "approved" ? (
                            <CheckCircle2 className="h-4 w-4 text-green-600" />
                          ) : step.status === "rejected" ? (
                            <XCircle className="h-4 w-4 text-red-600" />
                          ) : (
                            <Clock className="h-4 w-4 text-muted-foreground" />
                          )}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-[11px] font-bold uppercase text-foreground truncate">
                            {step.nama || "Unknown"}
                          </p>
                          <p className="text-[10px] text-muted-foreground">
                            {step.email || "-"}
                          </p>
                          {step.notes && (
                            <p className="text-[10px] text-muted-foreground mt-1 italic">
                              {step.notes}
                            </p>
                          )}
                        </div>
                        <Badge
                          variant={
                            step.status === "approved"
                              ? "default"
                              : step.status === "rejected"
                                ? "destructive"
                                : "secondary"
                          }
                          className="text-[9px] font-bold uppercase"
                        >
                          {step.status}
                        </Badge>
                      </div>
                    ))}
                  </div>
                )}

                {!modEditMode && receive?.rejection_reason && (
                  <div className="rounded-md border border-red-200 bg-red-50 p-3 text-[10px] text-red-700 dark:bg-red-900/30 dark:text-red-300 dark:border-red-800">
                    <span className="font-bold uppercase">Alasan Reject:</span>{" "}
                    {receive.rejection_reason}
                  </div>
                )}

                {!modEditMode && receive?.ri_status === "rejected" && (
                  <div className="space-y-2 rounded-md border border-border p-3">
                    <p className="text-[10px] font-bold uppercase text-muted-foreground">
                      RI ditolak
                    </p>
                    <p className="text-[11px] text-muted-foreground leading-relaxed">
                      {canRevise
                        ? "Perbaiki qty, barang, atau gudang penerima, lalu ajukan ulang. Approval akan diulang dari tahap pertama."
                        : "Hanya pembuat RI, PIC RI, atau moderator yang bisa merevisi dan mengajukan ulang RI ini."}
                    </p>
                    {canRevise && (
                      <Button
                        asChild
                        className="w-full h-8 gap-1.5 text-[10px] font-bold uppercase"
                      >
                        <Link href={`/receive/create?revisi=${receive.id}`}>
                          <FilePenLine className="h-3.5 w-3.5" />
                          Revisi &amp; Ajukan Ulang
                        </Link>
                      </Button>
                    )}
                  </div>
                )}

                {!modEditMode && revisions.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[10px] font-black uppercase text-muted-foreground flex items-center gap-1.5">
                      <History className="h-3.5 w-3.5" />
                      Riwayat Revisi
                    </p>
                    <div className="rounded-lg border border-border divide-y divide-border">
                      {revisions.map((rev) => {
                        const c = rev.changes || {};
                        const lines: string[] = [
                          ...(c.changed || []).map(
                            (x: any) =>
                              `${x.part_number}: ${x.qty_before} → ${x.qty_after}${x.gudang_changed ? " (gudang diubah)" : ""}`,
                          ),
                          ...(c.added || []).map(
                            (x: any) => `+ ${x.part_number} (${x.qty})`,
                          ),
                          ...(c.removed || []).map(
                            (x: any) => `− ${x.part_number} (${x.qty})`,
                          ),
                        ];
                        return (
                          <div key={rev.id} className="p-3 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <p className="text-[11px] font-bold text-foreground">
                                Revisi {rev.revision_no}
                                {rev.revised_by_nama ? ` · ${rev.revised_by_nama}` : ""}
                              </p>
                              <span className="text-[10px] text-muted-foreground whitespace-nowrap">
                                {formatDateTime(rev.created_at)}
                              </span>
                            </div>
                            {rev.rejection_reason && (
                              <p className="text-[10px] text-red-700 dark:text-red-300">
                                Ditolak{rev.rejected_by_nama ? ` oleh ${rev.rejected_by_nama}` : ""}:{" "}
                                {rev.rejection_reason}
                              </p>
                            )}
                            {rev.note && (
                              <p className="text-[10px] text-foreground">
                                Catatan revisi: {rev.note}
                              </p>
                            )}
                            {lines.length > 0 ? (
                              <ul className="text-[10px] text-muted-foreground space-y-0.5">
                                {lines.map((l, i) => (
                                  <li key={i} className="font-mono">{l}</li>
                                ))}
                              </ul>
                            ) : (
                              <p className="text-[10px] text-muted-foreground">
                                Item tidak berubah.
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {!modEditMode && isMyTurn && receive?.ri_status === "open" && (
                  <div className="space-y-2 rounded-md border border-border p-3">
                    <p className="text-[10px] font-bold uppercase text-muted-foreground">
                      Aksi Approval Anda
                    </p>
                    <div className="flex gap-2">
                      <Button
                        className="flex-1 h-8 text-[10px] font-bold uppercase"
                        onClick={openApproveFlow}
                        disabled={approvalSubmitting}
                      >
                        Setujui
                      </Button>
                      <Button
                        variant="destructive"
                        className="flex-1 h-8 text-[10px] font-bold uppercase"
                        onClick={openRejectFlow}
                        disabled={approvalSubmitting}
                      >
                        Tolak
                      </Button>
                    </div>
                    <Textarea
                      value={rejectionReason}
                      onChange={(event) =>
                        setRejectionReason(event.target.value)
                      }
                      placeholder="Alasan penolakan (wajib saat tolak)"
                      className="min-h-16 text-xs"
                    />
                  </div>
                )}
              </div>

              <Separator />

              {/* Items */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <p className="text-[10px] font-black uppercase text-muted-foreground flex items-center gap-1.5">
                    <Package className="h-3.5 w-3.5" />
                    Daftar Barang Diterima
                  </p>
                  <div className="flex items-center gap-3">
                    <Badge
                      variant="secondary"
                      className="text-[9px] font-bold gap-1"
                    >
                      <Package className="h-2.5 w-2.5" />
                      {items.length} jenis
                    </Badge>
                    <Badge className="text-[9px] font-bold gap-1 bg-primary/10 text-primary border-primary/20">
                      Total: {totalQty} pcs
                    </Badge>
                  </div>
                </div>

                <div className="rounded-lg border border-border overflow-hidden">
                  <Table>
                    <TableHeader className="bg-muted/50">
                      <TableRow className="h-9 hover:bg-transparent">
                        <TableHead className="text-[9px] font-black uppercase text-muted-foreground pl-4 w-32">
                          Part No.
                        </TableHead>
                        <TableHead className="text-[9px] font-black uppercase text-muted-foreground">
                          Nama Barang
                        </TableHead>
                        <TableHead className="text-[9px] font-black uppercase text-muted-foreground text-right pr-4 w-24">
                          Qty
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {items.length === 0 ? (
                        <TableRow>
                          <TableCell
                            colSpan={3}
                            className="h-16 text-center text-xs text-muted-foreground font-medium"
                          >
                            Tidak ada item
                          </TableCell>
                        </TableRow>
                      ) : (
                        items.map((item) => (
                          <TableRow
                            key={item.id}
                            className="border-b border-border/50 h-11 hover:bg-muted/20"
                          >
                            <TableCell className="pl-4">
                              <span className="text-sm font-black font-mono uppercase tracking-wide text-foreground">
                                {item.part_number}
                              </span>
                            </TableCell>
                            <TableCell>
                              <span className="text-[10px] font-medium text-muted-foreground uppercase leading-snug">
                                {item.part_name}
                              </span>
                              {(poKodes.length > 1 || lokasiDiterima.length > 1) && (
                                <p className="mt-0.5 text-[10px] text-muted-foreground">
                                  {[item.pos?.po_kode, item.penerima?.nama_cabang]
                                    .filter(Boolean)
                                    .join(" → ")}
                                </p>
                              )}
                            </TableCell>
                            <TableCell className="text-right pr-4">
                              {modEditMode && !modItemsLocked ? (
                                modDeletedItemIds.includes(item.id) ? (
                                  <span className="text-[9px] font-bold text-destructive italic">
                                    Dihapus
                                  </span>
                                ) : (
                                  <div className="flex items-center justify-end gap-1">
                                    <Input
                                      type="number"
                                      min={1}
                                      value={
                                        modItemsList.find((m) => m.id === item.id)
                                          ?.qty ?? item.qty
                                      }
                                      onChange={(e) =>
                                        modUpdateItemQty(
                                          item.id,
                                          Math.max(1, Number(e.target.value)),
                                        )
                                      }
                                      className="h-7 w-16 text-[11px] font-bold px-1.5 text-right"
                                    />
                                    <button
                                      onClick={() => modDeleteItem(item.id)}
                                      className="text-muted-foreground/40 hover:text-destructive transition-colors shrink-0"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                )
                              ) : (
                                <span className="text-xs font-bold text-foreground">
                                  {item.qty}{" "}
                                  <span className="text-muted-foreground font-medium text-[10px]">
                                    {item.satuan}
                                  </span>
                                </span>
                              )}
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </div>
              </div>

              <ModeratorEditLogPanel
                docType="receive"
                docId={Number(receiveId)}
                refreshKey={modLogRefreshKey}
              />

              {/* Footer meta */}
              <div className="flex items-center justify-end">
                <p className="text-[9px] font-medium text-muted-foreground/60 uppercase">
                  Dibuat:{" "}
                  {formatDateTime(receive.created_at)}
                </p>
              </div>
            </div>
          )}
        </div>

        <MRSignatureDialog
          open={signatureDialogOpen}
          onOpenChange={setSignatureDialogOpen}
          onConfirm={handleConfirmSignature}
        />
      </SheetContent>
    </Sheet>
  );
}
