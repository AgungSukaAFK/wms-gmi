"use client";

import React, { useEffect, useState, use } from "react";
import { useRouter } from "next/navigation";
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
import {
  Loader2,
  FileText,
  User,
  Building2,
  Calendar,
  CheckCircle2,
  Clock,
  XCircle,
  ThumbsUp,
  ThumbsDown,
  Printer,
  CreditCard,
  AlertCircle,
  Truck,
  ShieldAlert,
  Trash2,
  Save,
  RotateCcw,
  ArrowLeft,
  RefreshCw,
  Pencil,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/lib/toast";
import { approvePO, rejectPO } from "@/services/procurement-actions";
import {
  moderatorEditPO,
  ModeratorApprovalStep,
} from "@/services/moderator-edit-actions";
import { ApprovalFlowEditor } from "@/components/moderator/approval-flow-editor";
import { ModeratorEditLogPanel } from "@/components/moderator/moderator-edit-log-panel";
import { CascadeDeleteDialog } from "@/components/moderator/cascade-delete-dialog";
import { cn, formatDate } from "@/lib/utils";
import { MRSignatureDialog } from "@/components/mr/mr-signature-dialog";
import {
  canViewPOPrice,
  extractRoleNames,
  maskedPriceText,
} from "@/lib/po-price-access";
import { canRevisePO } from "@/lib/po-revision";
import {
  PO_STATUS_COLORS,
  PO_STATUS_LABELS,
  canManagePoItems,
} from "@/lib/po-item-status";
import { getPoEditAccess } from "@/services/po-revision-actions";
import { PoItemStatusPanel } from "@/components/po/po-item-status-panel";
import { PoRevisionHistory } from "@/components/po/po-revision-history";
import Link from "next/link";
import { Content } from "@/components/content";
import {
  computePoTotalsFromRecord,
  formatItemTax,
  itemTaxFromRow,
} from "@/lib/po-tax";
import { PoTaxSummary } from "@/components/po/po-tax-summary";
import { formatPoMoney, normalizePoCurrency } from "@/lib/po-currency";
import { PoNonPrPanel } from "@/components/po/po-non-pr-panel";
import { PoOutstandingPanel } from "@/components/po/po-outstanding-panel";
import { StatusBadge } from "@/components/status-badge";
import { poSoRefs } from "@/lib/so-reguler";
import { isNonPrPoItem, poHasNonPrItems } from "@/lib/po-non-pr";
import { getSessionUser } from "@/lib/supabase/session-user";

const STATUS_LABELS = PO_STATUS_LABELS;

export default function PODetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id: poId } = use(params);
  const router = useRouter();
  const supabase = createClient();

  const [po, setPo] = useState<any>(null);
  const [poItems, setPoItems] = useState<any[]>([]);
  const [linkedPrs, setLinkedPrs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [canViewPrice, setCanViewPrice] = useState(false);
  const [canRevise, setCanRevise] = useState(false);
  const [roleNames, setRoleNames] = useState<string[]>([]);
  // Hak edit PO (revisi purchasing/moderator atau edit approver sebelum RI).
  const [editAccess, setEditAccess] = useState<{
    mode: "revisi" | "approver" | "moderator" | null;
    reason?: string;
  }>({ mode: null });
  const [pendingRiQty, setPendingRiQty] = useState<Record<number, number>>({});

  // Approval states
  const [isRejectDialogOpen, setIsRejectDialogOpen] = useState(false);
  const [signatureDialogOpen, setSignatureDialogOpen] = useState(false);
  const [rejectionReason, setRejectionReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Moderator Edit state
  const [isModerator, setIsModerator] = useState(false);
  const [modEditMode, setModEditMode] = useState(false);
  const [modSaving, setModSaving] = useState(false);
  const [modTanggal, setModTanggal] = useState("");
  const [modEstimasi, setModEstimasi] = useState("");
  const [modPaymentTerm, setModPaymentTerm] = useState("");
  const [modKeterangan, setModKeterangan] = useState("");
  const [modApprovals, setModApprovals] = useState<ModeratorApprovalStep[]>(
    [],
  );
  const [modItemsList, setModItemsList] = useState<
    { id: number; part_number: string; qty: number }[]
  >([]);
  const [modDeletedItemIds, setModDeletedItemIds] = useState<number[]>([]);
  const [modLogRefreshKey, setModLogRefreshKey] = useState(0);
  const [revisionRefreshKey, setRevisionRefreshKey] = useState(0);

  useEffect(() => {
    if (poId) {
      fetchDetails();
      fetchCurrentUser();
    }
  }, [poId]);

  const fetchCurrentUser = async () => {
    const {
      data: { user },
    } = await getSessionUser(supabase);
    if (user) {
      setCurrentUser(user);
      const { data: profile } = await supabase
        .from("profiles")
        .select("id, roles:user_roles(roles(name,label))")
        .eq("id", user.id)
        .single();
      setCanViewPrice(canViewPOPrice(profile));
      setCanRevise(canRevisePO(extractRoleNames(profile as any)));
      setRoleNames(extractRoleNames(profile as any));
      setIsModerator(
        ((profile as any)?.roles || []).some(
          (r: any) => r.roles?.name === "moderator",
        ),
      );
    }
  };

  const fetchDetails = async () => {
    setLoading(true);
    try {
      const [{ data: poData }, { data: items }] = await Promise.all([
        supabase
          .from("pos")
          .select(
            `
            id, po_kode, po_tanggal, po_estimasi, po_status, po_receive_status,
            po_pic, po_pic_id, po_detail_status, po_payment_term, po_keterangan, approvals, created_at,
            po_harga_termasuk_pajak, po_ppn_mode, po_ppn_rate, po_ppn_amount,
            po_diskon_mode, po_diskon_value, po_ongkir, po_pph_type, po_pph_mode,
            po_pph_rate, po_pph_amount, po_tax_mode, po_jenis, po_pr_referensi, so_id, so_reguler(id, so_kode), so_refs:po_items(so_reguler_items(so_reguler(id, so_kode))), po_currency, po_revision,
            po_is_outstanding, cabang_id, cabang(nama_cabang),
            prs(
              id, pr_kode, cabang_id,
              cabang(nama_cabang),
              profiles(nama)
            )
          `,
          )
          .eq("id", poId)
          .single(),
        supabase
          .from("po_items")
          .select(
            "id, part_id, part_number, part_name, satuan, qty, harga, vendor_id, qty_received, qty_cancelled, cancel_reason, cancelled_by_nama, cancelled_at, item_detail_status, item_estimasi, item_status_note, item_status_updated_by_nama, item_status_updated_at, mr_id, pr_item_id, so_item_id, so_reguler_items(so_reguler(id, so_kode)), item_ppn_rate, item_pph_type, item_pph_rate, vendors(vendor_name)",
          )
          .eq("po_id", poId)
          .order("vendor_id", { nullsFirst: false }),
      ]);

      if (poData) setPo(poData);
      setPoItems(items || []);

      getPoEditAccess(Number(poId))
        .then((res) => setEditAccess({ mode: res.mode, reason: res.reason }))
        .catch(() => setEditAccess({ mode: null }));

      // Qty yang masih di RI menunggu approval (per item PO) + PR sumber
      // (lewat pr_items -> prs dalam satu query), bersamaan.
      const itemIds = (items || []).map((i: any) => i.id);
      const prItemIds = Array.from(
        new Set((items || []).map((i: any) => i.pr_item_id).filter(Boolean)),
      );
      const [pendingRes, prItemRes] = await Promise.all([
        itemIds.length > 0
          ? supabase
              .from("receive_items")
              .select("po_item_id, qty, receives!inner(ri_status)")
              .in("po_item_id", itemIds)
              .eq("receives.ri_status", "open")
          : null,
        prItemIds.length > 0
          ? supabase
              .from("pr_items")
              .select("pr_id, prs(id, pr_kode, pr_convert_status, cabang(nama_cabang))")
              .in("id", prItemIds)
          : null,
      ]);

      const pendingMap: Record<number, number> = {};
      for (const r of pendingRes?.data || []) {
        pendingMap[r.po_item_id] = (pendingMap[r.po_item_id] || 0) + Number(r.qty || 0);
      }
      setPendingRiQty(pendingMap);

      const prById = new Map<number, any>();
      for (const r of prItemRes?.data || []) {
        const pr: any = Array.isArray(r.prs) ? r.prs[0] : r.prs;
        if (pr?.id && !prById.has(pr.id)) prById.set(pr.id, pr);
      }
      setLinkedPrs(Array.from(prById.values()));
    } finally {
      setLoading(false);
    }
  };

  const nextApproval = po?.approvals?.find((a: any) => a.status === "pending");
  const isMyTurn =
    currentUser && nextApproval && nextApproval.userid === currentUser.id;

  const handleApprove = async () => {
    if (!poId) return;
    setSignatureDialogOpen(true);
  };

  const handleApproveConfirm = async (signature: {
    id: string;
    image_url: string;
    label: string;
  }) => {
    if (!poId) return;
    setSubmitting(true);
    try {
      const result = await approvePO(Number(poId), signature.image_url);
      if (result.success) {
        toast.success(
          result.isAllDone
            ? "PO telah disetujui sepenuhnya"
            : "Langkah approval berhasil",
        );
        await fetchDetails();
      } else {
        toast.error(result.error || "Gagal menyetujui");
      }
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleReject = async () => {
    if (!rejectionReason.trim()) {
      toast.error("Alasan penolakan wajib diisi");
      return;
    }
    if (!poId) return;
    setSubmitting(true);
    try {
      const result = await rejectPO(Number(poId), rejectionReason);
      if (result.success) {
        toast.success("PO berhasil ditolak");
        setIsRejectDialogOpen(false);
        setRejectionReason("");
        await fetchDetails();
      } else {
        toast.error(result.error || "Gagal menolak");
      }
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSubmitting(false);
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
    setModTanggal(po?.po_tanggal ? String(po.po_tanggal).slice(0, 10) : "");
    setModEstimasi(po?.po_estimasi ? String(po.po_estimasi).slice(0, 10) : "");
    setModPaymentTerm(po?.po_payment_term || "");
    setModKeterangan(po?.po_keterangan || "");
    setModItemsList(
      poItems.map((i) => ({
        id: i.id,
        part_number: i.part_number,
        qty: i.qty,
      })),
    );
    setModDeletedItemIds([]);
    setModApprovals((po?.approvals || []).map(normalizeApprovalStep));
    setModEditMode(true);
  };

  const modDeleteItem = (id: number) => {
    setModDeletedItemIds((prev) => [...prev, id]);
    setModItemsList((prev) => prev.filter((i) => i.id !== id));
  };

  const modUpdateItemQty = (id: number, qty: number) => {
    setModItemsList((prev) =>
      prev.map((i) => (i.id === id ? { ...i, qty } : i)),
    );
  };

  const modPreviouslyApprovedLike =
    !!po && ["approved", "completed", "closed"].includes(po.po_status);
  const modWillBeApproved =
    modApprovals.length > 0 &&
    modApprovals.every((a) => a.status === "approved");
  const modDowngradeLocked =
    modPreviouslyApprovedLike &&
    !!po?.po_receive_status &&
    po.po_receive_status !== "pending";
  const modBlockedDowngrade =
    modEditMode && modDowngradeLocked && !modWillBeApproved;

  const handleModSaveEdit = async () => {
    if (modApprovals.length === 0) {
      toast.error("Jalur approval tidak boleh kosong.");
      return;
    }
    if (modApprovals.some((a) => !a.userid || !a.nama)) {
      toast.error("Setiap tahap approval harus punya approver yang dipilih.");
      return;
    }
    if (
      modApprovals.some((a) => a.status === "rejected") &&
      !modApprovals.find((a) => a.status === "rejected")?.notes?.trim()
    ) {
      toast.error(
        "Catatan/alasan penolakan wajib diisi pada tahap yang di-reject.",
      );
      return;
    }

    const updatedItems = modItemsList
      .filter((m) => {
        const original = poItems.find((p) => p.id === m.id);
        return original && original.qty !== m.qty;
      })
      .map((m) => ({ id: m.id, qty: m.qty }));

    setModSaving(true);
    const res = await moderatorEditPO(Number(poId), {
      po_tanggal: modTanggal || undefined,
      po_estimasi: modEstimasi || null,
      po_payment_term: modPaymentTerm || null,
      po_keterangan: modKeterangan || null,
      updatedItems: updatedItems.length > 0 ? updatedItems : undefined,
      deletedItemIds:
        modDeletedItemIds.length > 0 ? modDeletedItemIds : undefined,
      approvals: modApprovals,
    });
    if (res.error) {
      toast.error(res.error);
      setModSaving(false);
      return;
    }
    toast.success("Moderator Edit berhasil disimpan.");
    setModEditMode(false);
    setModLogRefreshKey((k) => k + 1);
    await fetchDetails();
    setModSaving(false);
  };

  const itemsByVendor = React.useMemo(() => {
    const map: Record<string, { vendor: any; items: any[] }> = {};
    for (const item of poItems) {
      const key = item.vendor_id?.toString() ?? "null";
      if (!map[key]) {
        map[key] = { vendor: item.vendors, items: [] };
      }
      map[key].items.push(item);
    }
    return Object.entries(map);
  }, [poItems]);

  const poTax = po ? computePoTotalsFromRecord(po, poItems) : null;

  const formatCurrency = (n: number) =>
    formatPoMoney(n, po?.po_currency);

  const getReceiveBadge = (status: string) => {
    switch (status) {
      case "complete":
        return (
          <Badge className="bg-success/10 text-success border-none font-bold text-[10px] uppercase">
            Selesai
          </Badge>
        );
      case "partial":
        return (
          <Badge
            variant="outline"
            className="text-warning border-warning/30 bg-warning/10 font-bold text-[10px] uppercase"
          >
            Partial
          </Badge>
        );
      default:
        return (
          <Badge
            variant="secondary"
            className="font-bold text-[10px] uppercase text-muted-foreground"
          >
            Menunggu
          </Badge>
        );
    }
  };

  if (loading && !po) {
    return (
      <div className="col-span-12 flex items-center justify-center min-h-[60vh]">
        <div className="text-center space-y-4">
          <Loader2 className="h-12 w-12 animate-spin text-primary mx-auto" />
          <p className="text-muted-foreground font-bold uppercase tracking-widest animate-pulse">
            Memuat Dokumen PO...
          </p>
        </div>
      </div>
    );
  }

  if (!loading && !po) {
    return (
      <Content>
        <div className="flex flex-col items-center justify-center gap-4 py-12 text-center">
          <FileText className="h-10 w-10 text-muted-foreground/40" />
          <div>
            <p className="font-bold text-foreground uppercase">
              Purchase Order tidak ditemukan
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              Dokumen dengan ID ini tidak ada atau sudah dihapus.
            </p>
          </div>
          <Link href="/po">
            <Button variant="outline" className="gap-2">
              <ArrowLeft className="h-4 w-4" /> Kembali ke Daftar PO
            </Button>
          </Link>
        </div>
      </Content>
    );
  }

  return (
    <>
      <Content>
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Link href="/po">
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 rounded-full"
              >
                <ArrowLeft className="h-4 w-4" />
              </Button>
            </Link>
            <div className="h-10 w-10 bg-primary rounded flex items-center justify-center shadow-sm text-primary-foreground">
              <FileText className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-bold text-foreground tracking-tight uppercase">
                  {po?.po_kode}
                </h1>
                {Number(po?.po_revision) > 0 && (
                  <Badge
                    variant="outline"
                    className="text-[9px] font-black uppercase border-primary/40 text-primary"
                  >
                    Rev. {po.po_revision}
                  </Badge>
                )}
                {po?.po_is_outstanding && (
                  <Badge
                    variant="outline"
                    className="text-[9px] font-black uppercase border-primary/40 bg-primary/10 text-primary"
                  >
                    Outstanding
                  </Badge>
                )}
                <StatusBadge
                  status={po?.po_status}
                  label={STATUS_LABELS[po?.po_status ?? ""]}
                  color={PO_STATUS_COLORS[po?.po_status ?? ""]}
                  tone="solid"
                />
                {getReceiveBadge(po?.po_receive_status)}
              </div>
              <p className="text-[10px] text-muted-foreground font-bold uppercase mt-1 flex items-center gap-1.5">
                <User className="h-3 w-3" /> {po?.po_pic || "-"}
                <span className="mx-1">·</span>
                <Building2 className="h-3 w-3" />{" "}
                {po?.prs?.cabang?.nama_cabang || po?.cabang?.nama_cabang || "-"}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {editAccess.mode && !modEditMode && po && (
              <Link href={`/po/${poId}/edit`}>
                <Button
                  size="sm"
                  variant="outline"
                  className="gap-2 font-semibold"
                  title={
                    editAccess.mode === "approver"
                      ? "Edit sebagai approver (sebelum ada RI) — approval tidak diulang"
                      : editAccess.mode === "moderator"
                        ? "Edit moderator (PO CLOSED) — approval tidak diulang, item batal terkunci"
                        : "Revisi PO — approval diulang dari awal (moderator bisa memilih pertahankan approval)"
                  }
                >
                  <Pencil className="h-4 w-4" /> Edit PO
                </Button>
              </Link>
            )}
            {isModerator && !modEditMode && (
              <Button
                size="sm"
                variant="outline"
                className="gap-2 font-semibold border-warning/40 text-warning hover:bg-warning/10"
                onClick={enterModEditMode}
              >
                <ShieldAlert className="h-4 w-4" /> Moderator Edit
              </Button>
            )}
            {isModerator && !modEditMode && po && (
              <CascadeDeleteDialog
                docType="po"
                docId={Number(poId)}
                docLabel={po.po_kode}
                triggerLabel="Hapus PO"
                onDeleted={() => router.push("/po")}
              />
            )}
            {modEditMode && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  className="gap-2 font-semibold text-muted-foreground"
                  onClick={() => setModEditMode(false)}
                  disabled={modSaving}
                >
                  <RotateCcw className="h-4 w-4" /> Batal
                </Button>
                <Button
                  size="sm"
                  className="gap-2 font-semibold bg-warning text-warning-foreground hover:bg-warning/90"
                  onClick={handleModSaveEdit}
                  disabled={modSaving || modBlockedDowngrade}
                  title={
                    modBlockedDowngrade
                      ? "Tidak bisa disimpan: status approval akan turun dari 'approved' padahal PO sudah mulai diterima."
                      : undefined
                  }
                >
                  {modSaving ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Save className="h-4 w-4" />
                  )}
                  Simpan Moderator Edit
                </Button>
              </>
            )}
            {["approved", "completed", "closed"].includes(po?.po_status) && (
              <Button
                onClick={() => window.open(`/po/${poId}/print`, "_blank")}
                variant="outline"
                size="sm"
                className="gap-2 font-semibold"
              >
                <Printer className="h-4 w-4" /> Cetak PO
              </Button>
            )}
            <Button
              variant="outline"
              size="icon"
              className="shrink-0"
              onClick={fetchDetails}
            >
              <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
            </Button>
          </div>
        </div>
      </Content>

      {modEditMode && (
        <Content>
          <div className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5">
            <p className="text-[11px] font-semibold text-warning">
              Mode Moderator Edit aktif — header (non-harga), qty item, dan
              jalur/status approval bisa diubah bebas, di luar giliran
              approval normal. Harga & vendor tidak bisa diedit di mode ini.
              Tambah item baru tidak didukung. Perubahan tercatat di Riwayat
              Moderator Edit.
            </p>
          </div>
        </Content>
      )}

      <Content title="Informasi PO">
        {modEditMode ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-[9px] font-bold uppercase text-muted-foreground">
                Tanggal PO
              </Label>
              <Input
                type="date"
                value={modTanggal}
                onChange={(e) => setModTanggal(e.target.value)}
                className="h-9 text-[11px] font-bold"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-[9px] font-bold uppercase text-muted-foreground">
                Estimasi Terima
              </Label>
              <Input
                type="date"
                value={modEstimasi}
                onChange={(e) => setModEstimasi(e.target.value)}
                className="h-9 text-[11px] font-bold"
              />
            </div>
            <div className="sm:col-span-2 space-y-1">
              <Label className="text-[9px] font-bold uppercase text-muted-foreground">
                Syarat Pembayaran
              </Label>
              <Input
                value={modPaymentTerm}
                onChange={(e) => setModPaymentTerm(e.target.value)}
                placeholder="mis. Net 30"
                className="h-9 text-[11px] font-bold"
              />
            </div>
            <div className="sm:col-span-2 space-y-1">
              <Label className="text-[9px] font-bold uppercase text-muted-foreground">
                Keterangan
              </Label>
              <Textarea
                value={modKeterangan}
                onChange={(e) => setModKeterangan(e.target.value)}
                className="min-h-16 resize-none text-[11px]"
              />
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="bg-muted/40 border border-border rounded-lg p-3">
              <p className="text-[9px] font-bold uppercase text-muted-foreground mb-1">
                Tanggal PO
              </p>
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-foreground">
                <Calendar className="h-3 w-3 text-muted-foreground" />
                {formatDate(po?.po_tanggal)}
              </div>
            </div>
            <div className="bg-muted/40 border border-border rounded-lg p-3">
              <p className="text-[9px] font-bold uppercase text-muted-foreground mb-1">
                Estimasi Terima
              </p>
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-foreground">
                <Truck className="h-3 w-3 text-muted-foreground" />
                {formatDate(po?.po_estimasi)}
              </div>
            </div>
            {po && (
              <div className="sm:col-span-2 bg-muted/40 border border-border rounded-lg p-3">
                <p className="text-[9px] font-bold uppercase text-muted-foreground mb-1">
                  Syarat Pembayaran & Mata Uang
                </p>
                <div className="flex items-center gap-1.5 text-[11px] font-bold text-foreground">
                  <CreditCard className="h-3 w-3 text-muted-foreground" />
                  {po.po_payment_term || "-"}
                  <Badge variant="outline" className="ml-1 text-[9px] font-bold">
                    {normalizePoCurrency(po.po_currency)}
                  </Badge>
                </div>
              </div>
            )}
            {po?.po_keterangan && (
              <div className="sm:col-span-2 bg-muted/40 border border-border rounded-lg p-3">
                <p className="text-[9px] font-bold uppercase text-muted-foreground mb-1">
                  Keterangan
                </p>
                <p className="text-[11px] text-foreground whitespace-pre-wrap">
                  {po.po_keterangan}
                </p>
              </div>
            )}
          </div>
        )}
      </Content>

      {po && poItems.length > 0 && !modEditMode && (
        <Content title="Status per Barang">
          <PoItemStatusPanel
            poId={Number(poId)}
            poStatus={po.po_status}
            poJenis={po.po_jenis}
            items={poItems}
            canManage={canManagePoItems(roleNames, po.approvals, currentUser?.id)}
            pendingRiQty={pendingRiQty}
            onChanged={async () => {
              // Batal / pulih item tercatat di Riwayat PO & Riwayat Moderator.
              setRevisionRefreshKey((k) => k + 1);
              setModLogRefreshKey((k) => k + 1);
              await fetchDetails();
            }}
          />
        </Content>
      )}

      {poHasNonPrItems(po) && poItems.some((i: any) => isNonPrPoItem(po, i)) && (
        <Content
          title={
            po.po_jenis === "campuran"
              ? "Item Non-PR — Job Costing & Link PR"
              : "PO Non-PR — Job Costing & Link PR"
          }
        >
          <PoNonPrPanel
            poId={Number(poId)}
            poStatus={po.po_status}
            prReferensi={po.po_pr_referensi}
            items={poItems.filter((i: any) => isNonPrPoItem(po, i))}
            canLink={canViewPrice || isModerator}
            isModerator={isModerator}
          />
        </Content>
      )}

      {po?.po_is_outstanding && (
        <Content title="PO Outstanding — Lokasi & Hubungkan ke PR">
          <PoOutstandingPanel
            poId={Number(poId)}
            poStatus={po.po_status}
            cabangId={po.cabang_id ?? null}
            canEdit={canRevise}
            onChanged={fetchDetails}
          />
        </Content>
      )}

      {(po?.po_jenis === "so" ||
        (po?.po_jenis === "campuran" && poSoRefs(po).length > 0)) && (
        <Content title="Referensi SO Reguler">
          <div className="flex flex-wrap items-center gap-2">
            {poSoRefs(po).length > 0 ? (
              poSoRefs(po).map((so) => (
                <Link key={so.id} href={`/so-reguler/so/${so.id}`}>
                  <Badge
                    variant="outline"
                    className="text-[10px] font-bold uppercase font-mono hover:bg-muted transition-colors cursor-pointer"
                  >
                    {so.so_kode}
                  </Badge>
                </Link>
              ))
            ) : (
              <span className="text-xs text-muted-foreground italic">-</span>
            )}
            <span className="text-[10px] text-muted-foreground font-medium">
              {po.po_jenis === "campuran" ? "Item SO d" : "D"}iterima di gudang{" "}
              {po.cabang?.nama_cabang || "-"}, lalu dikirim ke customer lewat DO
              Reguler dari SO masing-masing item.
            </span>
          </div>
        </Content>
      )}

      {po?.po_jenis !== "non_pr" &&
        po?.po_jenis !== "so" &&
        (po?.po_jenis !== "campuran" || linkedPrs.length > 0) && (
      <Content title="Referensi Purchase Request">
        <div className="flex flex-wrap items-center gap-2">
          {linkedPrs.length > 0 ? (
            linkedPrs.map((pr) => (
              <Link key={pr.id} href={`/pr/${pr.id}`}>
                <Badge
                  variant="outline"
                  className="text-[10px] font-bold uppercase font-mono hover:bg-muted transition-colors cursor-pointer"
                >
                  {pr.pr_kode}
                </Badge>
              </Link>
            ))
          ) : (
            <span className="text-xs text-muted-foreground italic">
              {po?.prs?.pr_kode || "-"}
            </span>
          )}
        </div>
      </Content>
      )}

      {((po?.approvals && po.approvals.length > 0) || modEditMode) && (
        <Content title="Alur Approval">
          <div className="space-y-3">
            {modEditMode ? (
              <div className="space-y-3">
                {modDowngradeLocked && (
                  <div
                    className={cn(
                      "rounded-lg border px-3 py-2.5 text-[11px] font-semibold leading-relaxed",
                      modBlockedDowngrade
                        ? "border-destructive/40 bg-destructive/10 text-destructive"
                        : "border-warning/40 bg-warning/10 text-warning",
                    )}
                  >
                    {modBlockedDowngrade ? (
                      <>
                        Tidak bisa disimpan: PO ini sudah mulai diterima
                        (partial/complete), tapi jalur approval yang Anda atur
                        sekarang membuat status turun dari{" "}
                        <strong>approved</strong>. Kembalikan semua tahap ke
                        approved, atau bereskan dulu penerimaannya sebelum
                        menurunkan status.
                      </>
                    ) : (
                      <>
                        PO ini sudah mulai diterima (partial/complete). Status
                        approval tidak bisa diturunkan dari{" "}
                        <strong>approved</strong> selama penerimaan tersebut
                        belum dibereskan.
                      </>
                    )}
                  </div>
                )}
                <ApprovalFlowEditor
                  steps={modApprovals}
                  onChange={setModApprovals}
                  templateType="Purchase Order"
                  templateCabangId={po?.cabang_id ?? null}
                  requesterId={po?.po_pic_id ?? null}
                />
              </div>
            ) : (
              <div className="space-y-2">
                {(po.approvals as any[]).map((step: any, i: number) => (
                  <div
                    key={i}
                    className={cn(
                      "flex items-center gap-3 p-3 rounded-lg border transition-all",
                      step.status === "approved"
                        ? "bg-success/5 border-success/20"
                        : step.status === "rejected"
                          ? "bg-destructive/5 border-destructive/20"
                          : "bg-muted/40 border-border",
                    )}
                  >
                    <div className="shrink-0">
                      {step.status === "approved" ? (
                        <CheckCircle2 className="h-5 w-5 text-success" />
                      ) : step.status === "rejected" ? (
                        <XCircle className="h-5 w-5 text-destructive" />
                      ) : (
                        <Clock className="h-5 w-5 text-muted-foreground" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-[11px] font-bold text-foreground truncate">
                        {step.nama}
                      </p>
                      <p className="text-[9px] text-muted-foreground font-medium uppercase">
                        {step.type}
                      </p>
                      {step.notes && (
                        <p className="text-[9px] text-destructive mt-1 italic">
                          &ldquo;{step.notes}&rdquo;
                        </p>
                      )}
                    </div>
                    <div className="shrink-0 text-right">
                      {step.status === "pending" ? (
                        <Badge variant="outline" className="text-[9px] font-bold uppercase">
                          Menunggu
                        </Badge>
                      ) : (
                        <p className="text-[9px] text-muted-foreground font-medium">
                          {step.processed_at
                            ? formatDate(step.processed_at)
                            : ""}
                        </p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {isMyTurn && po?.po_status === "open" && !modEditMode && (
              <div className="p-4 bg-primary/5 border border-primary/20 rounded-xl space-y-3">
                <div className="flex items-start gap-2 text-[10px] text-primary font-bold uppercase">
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                  Giliran Anda untuk menyetujui PO ini
                </div>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    className="flex-1 gap-2 font-bold text-xs uppercase"
                    onClick={handleApprove}
                    disabled={submitting}
                  >
                    {submitting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ThumbsUp className="h-3.5 w-3.5" />
                    )}
                    Setuju
                  </Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    className="flex-1 gap-2 font-bold text-xs uppercase"
                    onClick={() => setIsRejectDialogOpen(true)}
                    disabled={submitting}
                  >
                    <ThumbsDown className="h-3.5 w-3.5" />
                    Tolak
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Content>
      )}

      {poTax && (
        <Content title="Ringkasan Pajak, Diskon & Ongkir">
          <PoTaxSummary
            po={po}
            poTax={poTax}
            canViewPrice={canViewPrice}
            formatCurrency={formatCurrency}
          />
        </Content>
      )}

      <Content title="Daftar Item (per Vendor)">
        <div className="space-y-4">
          {itemsByVendor.map(([vendorKey, group]) => {
            const total = group.items.reduce(
              (sum, it) => sum + it.qty * it.harga,
              0,
            );
            return (
              <div
                key={vendorKey}
                className="border border-border rounded-xl overflow-hidden shadow-sm"
              >
                <div className="flex items-center justify-between bg-muted/60 px-4 py-2.5 border-b border-border">
                  <div className="flex items-center gap-2">
                    <Building2 className="h-3.5 w-3.5 text-muted-foreground" />
                    <span className="text-[11px] font-bold text-foreground uppercase wrap-break-word">
                      {group.vendor?.vendor_name ?? "Vendor Belum Ditentukan"}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] font-bold text-foreground">
                      {maskedPriceText(canViewPrice, formatCurrency(total))}
                    </span>
                    {["approved", "completed", "closed"].includes(po?.po_status) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-[9px] font-bold uppercase gap-1 text-primary"
                        onClick={() =>
                          window.open(
                            `/po/${poId}/print?vendor_id=${vendorKey}`,
                            "_blank",
                          )
                        }
                      >
                        <Printer className="h-3 w-3" /> Cetak
                      </Button>
                    )}
                  </div>
                </div>
                <Table
                  className="table-fixed w-full"
                  containerClassName="max-h-[55vh] overflow-y-auto"
                >
                  <TableHeader className="bg-muted/20 [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-muted [&_th]:shadow-[0_2px_4px_-2px_rgba(0,0,0,0.15)]">
                    <TableRow className="h-8 hover:bg-transparent border-b border-border/50">
                      <TableHead className="text-[9px] font-bold uppercase text-muted-foreground pl-4 w-28">
                        Part No.
                      </TableHead>
                      <TableHead className="text-[9px] font-bold uppercase text-muted-foreground">
                        Nama Barang
                      </TableHead>
                      <TableHead className="text-[9px] font-bold uppercase text-muted-foreground text-right w-20">
                        Qty
                      </TableHead>
                      <TableHead className="text-[9px] font-bold uppercase text-muted-foreground text-right pr-4 w-24">
                        Diterima
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {group.items.map((item: any) => {
                      const isComplete = item.qty_received >= item.qty;
                      return (
                        <TableRow
                          key={item.id}
                          className="border-b border-border/30 hover:bg-muted/20"
                        >
                          <TableCell className="pl-4 py-2.5">
                            <span
                              className="inline-block max-w-full rounded bg-muted px-1.5 py-0.5 text-sm font-mono font-black text-foreground break-all tracking-wide"
                              title={item.part_number}
                            >
                              {item.part_number}
                            </span>
                            {(() => {
                              const si = Array.isArray(item.so_reguler_items)
                                ? item.so_reguler_items[0]
                                : item.so_reguler_items;
                              const so = Array.isArray(si?.so_reguler)
                                ? si.so_reguler[0]
                                : si?.so_reguler;
                              return so?.so_kode ? (
                                <Link
                                  href={`/so-reguler/so/${so.id}`}
                                  className="mt-0.5 block text-[9px] font-bold font-mono uppercase text-primary hover:underline"
                                >
                                  SO {so.so_kode}
                                </Link>
                              ) : null;
                            })()}
                          </TableCell>
                          <TableCell className="py-2.5 min-w-0">
                            <p
                              className="text-[10px] font-medium text-muted-foreground leading-tight truncate"
                              title={item.part_name}
                            >
                              {item.part_name}
                            </p>
                            <p className="text-[9px] text-muted-foreground font-medium">
                              {maskedPriceText(
                                canViewPrice,
                                `${formatCurrency(item.harga)} / ${item.satuan}`,
                              )}
                              {poTax?.taxMode === "item" && (
                                <span className="ml-1 text-primary">
                                  · {formatItemTax(itemTaxFromRow(item))}
                                </span>
                              )}
                            </p>
                          </TableCell>
                          <TableCell className="text-right py-2.5">
                            {modEditMode && Number(item.qty_cancelled) > 0 ? (
                              <span className="text-[9px] font-bold text-destructive uppercase">
                                {item.qty} {item.satuan} · batal {item.qty_cancelled}
                              </span>
                            ) : modEditMode ? (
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
                              <>
                                <span className="text-[11px] font-bold text-foreground">
                                  {item.qty}
                                </span>
                                <span className="text-[9px] text-muted-foreground ml-1">
                                  {item.satuan}
                                </span>
                                {Number(item.qty_cancelled) > 0 && (
                                  <span className="block text-[9px] font-bold text-destructive uppercase">
                                    Batal {item.qty_cancelled}
                                  </span>
                                )}
                              </>
                            )}
                          </TableCell>
                          <TableCell className="text-right pr-4 py-2.5">
                            <span
                              className={cn(
                                "text-[11px] font-bold",
                                isComplete
                                  ? "text-success"
                                  : item.qty_received > 0
                                    ? "text-warning"
                                    : "text-muted-foreground",
                              )}
                            >
                              {item.qty_received}
                            </span>
                            <span className="text-[9px] text-muted-foreground ml-0.5">
                              / {item.qty}
                            </span>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            );
          })}
        </div>
      </Content>

      <Content>
        <PoRevisionHistory
          poId={Number(poId)}
          canViewPrice={canViewPrice}
          createdAt={po?.created_at}
          createdBy={po?.po_pic}
          refreshKey={revisionRefreshKey}
        />
      </Content>

      <Content>
        <ModeratorEditLogPanel
          docType="po"
          docId={Number(poId)}
          refreshKey={modLogRefreshKey}
        />
      </Content>

      {/* Reject Dialog */}
      <Dialog open={isRejectDialogOpen} onOpenChange={setIsRejectDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Tolak Purchase Order</DialogTitle>
            <DialogDescription>
              Berikan alasan penolakan PO <strong>{po?.po_kode}</strong>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Textarea
              placeholder="Alasan penolakan..."
              className="min-h-24 resize-none"
              value={rejectionReason}
              onChange={(e) => setRejectionReason(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => {
                setIsRejectDialogOpen(false);
                setRejectionReason("");
              }}
              disabled={submitting}
            >
              Batal
            </Button>
            <Button
              variant="destructive"
              onClick={handleReject}
              disabled={submitting || !rejectionReason.trim()}
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                "Konfirmasi Tolak"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <MRSignatureDialog
        open={signatureDialogOpen}
        onOpenChange={setSignatureDialogOpen}
        onConfirm={handleApproveConfirm}
      />
    </>
  );
}
