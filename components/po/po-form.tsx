"use client";

import React, { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { Content } from "@/components/content";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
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
  ArrowLeft,
  Search,
  ShoppingCart,
  Building2,
  Calendar,
  Package,
  Loader2,
  ChevronRight,
  CheckCircle2,
  User,
  CreditCard,
  AlertCircle,
  FileText,
  ShieldCheck,
  Percent,
  ReceiptText,
  X,
  History,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "@/lib/toast";
import { createPurchaseOrder } from "@/services/procurement-actions";
import {
  getPoEditAccess,
  revisePurchaseOrder,
} from "@/services/po-revision-actions";
import { useDebounce } from "use-debounce";
import Link from "next/link";
import { cn, formatDate, toYmdLocal } from "@/lib/utils";
import { MRSignatureDialog } from "@/components/mr/mr-signature-dialog";
import { DatePickerString } from "@/components/date-picker-string";
import { canViewPOPrice, maskedPriceText } from "@/lib/po-price-access";
import { PrConvertStatusBadge } from "@/components/pr/pr-convert-status-badge";
import {
  computePoTotals,
  getPphDefaultRate,
  getPoTaxLines,
  itemTaxFromRow,
  normalizeItemTax,
  normalizePoTaxMode,
  PPH_TYPE_OPTIONS,
  PPN_RATE_OPTIONS,
  type PoItemTax,
  type PoTaxMode,
} from "@/lib/po-tax";
import { PoVendorPicker, type PoVendorOption } from "@/components/po/po-vendor-picker";
import { PoItemTaxPicker } from "@/components/po/po-item-tax-picker";
import { fetchPrItemConvertedQty } from "@/lib/pr-po-coverage";
import {
  PO_ITEM_SOURCE_LABEL,
  PO_JENIS_LABEL,
  derivePoJenis,
  poItemSource,
  type PoItemSource,
} from "@/lib/po-non-pr";
import {
  computeSoItemRemaining,
  fetchSoItemFulfillment,
} from "@/lib/so-reguler";
import {
  PO_CURRENCY_OPTIONS,
  formatPoMoney,
  getPoCurrencySymbol,
  type PoCurrency,
} from "@/lib/po-currency";
import { PoMoneyInput } from "@/components/po/po-money-input";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { orIlikePattern } from "@/lib/supabase/search-filter";
import { getSessionUser } from "@/lib/supabase/session-user";

type Step = 1 | 2 | 3;

interface POItem {
  // null semua untuk item PO Non-PR (dipilih bebas dari master barang).
  mr_id: number | null;
  // Diisi untuk PO dari SO Reguler (1 PO bisa dari banyak SO).
  so_item_id?: number | null;
  so_id?: number | null;
  so_kode?: string;
  // Qty asli di SO (preview langkah 1).
  qty_so?: number;
  pr_item_id: number | null;
  pr_id: number | null;
  pr_kode: string;
  part_id: number;
  part_number: string;
  part_name: string;
  satuan: string;
  // Qty asli di PR (hanya item dari PR), untuk preview di langkah 1.
  qty_pr?: number;
  remaining: number;
  selected: boolean;
  qty: number;
  harga: number;
  vendor_id: number | null;
  // Vendor baris (untuk tampilan picker vendor per item).
  vendor?: PoVendorOption | null;
  // Tarif pajak item (dipakai kalau mode pajak = per item).
  item_ppn_rate?: number;
  item_pph_type?: string | null;
  item_pph_rate?: number;
  // Edit/Revisi PO: id po_items untuk item lama (null = item baru) dan qty
  // yang sudah diterima (batas bawah qty, item tidak bisa dihapus bila > 0).
  po_item_id?: number | null;
  qty_received?: number;
  // Qty item yang sudah dibatalkan (PO CLOSED). > 0 = baris terkunci.
  qty_cancelled?: number;
}

const PAYMENT_TERM_PRESETS = [
  "Cash / COD",
  "NET 7",
  "NET 14",
  "NET 30",
  "NET 45",
  "NET 60",
  "DP 30%",
  "DP 50%",
  "Kredit",
];

export function PoForm({ editPoId }: { editPoId?: number } = {}) {
  const { confirm, confirmDialog } = useConfirmDialog();
  const isEdit = Boolean(editPoId);
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialSoId = Number(searchParams.get("so_id")) || null;
  const supabase = createClient();
  const [step, setStep] = useState<Step>(1);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // User & auth
  const [userProfile, setUserProfile] = useState<any>(null);
  const [canViewPrice, setCanViewPrice] = useState(false);

  // Sumber item (2026-12-10): satu PO boleh campur item dari PR WMS, SO
  // Reguler, dan Non-PR (bebas dari master barang, PR cuma referensi teks).
  // Tab hanya memilih panel yang tampil -- item dari tab lain tetap ada.
  // Jenis PO diturunkan dari item (derivePoJenis, lib/po-non-pr.ts).
  const [sourceTab, setSourceTab] = useState<PoItemSource>("pr");
  const [prReferensi, setPrReferensi] = useState("");
  const [barangSearch, setBarangSearch] = useState("");
  const [debouncedBarangSearch] = useDebounce(barangSearch, 300);
  const [barangResults, setBarangResults] = useState<any[]>([]);
  const [barangLoading, setBarangLoading] = useState(false);
  const [barangPopoverOpen, setBarangPopoverOpen] = useState(false);
  // Edit PO Outstanding (import ERP, lib/po-outstanding.ts): item dimuat apa
  // adanya & barang bisa ditambah dari master seperti Non-PR; link ke PR
  // dikelola dari detail PO, bukan di form ini.
  const [isOutstanding, setIsOutstanding] = useState(false);

  // PO dari SO Reguler: bisa lebih dari 1 SO (2026-11-18), item = sisa SO
  // yang belum di-PO/DO. Tiap baris item tetap terikat ke 1 item SO.
  const [selectedSos, setSelectedSos] = useState<any[]>([]);
  const [loadingSoIds, setLoadingSoIds] = useState<number[]>([]);
  const [expandedSoIds, setExpandedSoIds] = useState<number[]>([]);
  const [soResults, setSoResults] = useState<any[]>([]);
  const [soSearch, setSoSearch] = useState("");
  const [debouncedSoSearch] = useDebounce(soSearch, 300);
  const [soPopoverOpen, setSoPopoverOpen] = useState(false);
  // Gudang penerima PO dari SO (SO tidak punya lokasi). Default gudang akun.
  const [soCabangId, setSoCabangId] = useState("");
  // Edit: gudang/lokasi PO diganti manual (dikirim ke server hanya kalau ya).
  const [cabangTouched, setCabangTouched] = useState(false);
  const [cabangOptions, setCabangOptions] = useState<
    { id: number; nama_cabang: string }[]
  >([]);

  // Step 1 — Select PR
  const [prs, setPrs] = useState<any[]>([]);
  const [prSearch, setPrSearch] = useState("");
  const [debouncedPrSearch] = useDebounce(prSearch, 300);
  const [prPopoverOpen, setPrPopoverOpen] = useState(false);
  const [selectedPrs, setSelectedPrs] = useState<any[]>([]);
  // PR yang item-nya sedang dimuat, dan PR yang daftar item-nya dibuka.
  const [loadingPrIds, setLoadingPrIds] = useState<number[]>([]);
  const [expandedPrIds, setExpandedPrIds] = useState<number[]>([]);

  // Step 2 — Item & harga per item. Vendor default satu per dokumen; bisa
  // dialihkan ke vendor per item (vendorMode "item"). Pajak default per
  // dokumen; bisa per item (taxMode "item", tarif di tiap baris).
  const [poItems, setPoItems] = useState<POItem[]>([]);
  const [selectedVendor, setSelectedVendor] = useState<PoVendorOption | null>(null);
  const [vendorMode, setVendorMode] = useState<"single" | "item">("single");
  const [taxMode, setTaxMode] = useState<PoTaxMode>("document");

  // Step 3 — PO Header
  const [poKode, setPoKode] = useState("");
  const [poTanggal, setPoTanggal] = useState(toYmdLocal());
  const [poEstimasi, setPoEstimasi] = useState("");
  const [poPaymentTerm, setPoPaymentTerm] = useState("");
  const [paymentTermCustom, setPaymentTermCustom] = useState(false);
  const [poKeterangan, setPoKeterangan] = useState("");
  const [poCurrency, setPoCurrency] = useState<PoCurrency>("IDR");
  const currencySymbol = getPoCurrencySymbol(poCurrency);

  // Pajak, diskon & ongkir
  const [hargaTermasukPajak, setHargaTermasukPajak] = useState(false);
  const [ppnMode, setPpnMode] = useState<"percent" | "amount">("amount");
  const [ppnRate, setPpnRate] = useState(0);
  const [ppnAmountManual, setPpnAmountManual] = useState(0);
  const [diskonMode, setDiskonMode] = useState<"percent" | "amount">("amount");
  const [diskonValue, setDiskonValue] = useState(0);
  const [ongkir, setOngkir] = useState(0);
  const [pphType, setPphType] = useState("");
  const [pphMode, setPphMode] = useState<"percent" | "amount">("amount");
  const [pphRate, setPphRate] = useState(0);
  const [pphAmountManual, setPphAmountManual] = useState(0);

  // Approval template
  const [templates, setTemplates] = useState<any[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [templateSearch, setTemplateSearch] = useState("");
  const [templatePopoverOpen, setTemplatePopoverOpen] = useState(false);

  // Signature dialog
  const [isSignatureOpen, setIsSignatureOpen] = useState(false);

  // Edit/Revisi PO
  const [editPo, setEditPo] = useState<any | null>(null);
  const [editLoading, setEditLoading] = useState(isEdit);
  const [editAllowed, setEditAllowed] = useState<boolean | null>(
    isEdit ? null : true,
  );
  const [revisionReason, setRevisionReason] = useState("");
  // "revisi" = purchasing/moderator (approval diulang); "approver" = approver
  // PO mengedit sebelum ada RI (approval tetap). Lihat getPoEditAccess.
  // "moderator" = moderator mengedit tanpa approval ulang (wajib untuk PO
  // CLOSED, opsional lewat keepApproval untuk PO lain).
  const [editMode, setEditMode] = useState<"revisi" | "approver" | "moderator" | null>(null);
  const [canKeepApproval, setCanKeepApproval] = useState(false);
  const [keepApproval, setKeepApproval] = useState(false);
  const [editDeniedReason, setEditDeniedReason] = useState<string | null>(null);
  // Editor moderator: semua batasan jadi peringatan (override), lihat
  // revisePurchaseOrder. Berlaku untuk mode revisi maupun pertahankan approval.
  const [isModeratorEditor, setIsModeratorEditor] = useState(false);
  // Approver tanpa akses harga: harga/pajak/diskon/ongkir terkunci.
  const [priceLocked, setPriceLocked] = useState(false);
  const isApproverEdit = isEdit && editMode === "approver";
  // Override moderator: tidak ada clamp qty / kunci item / wajib harga-vendor
  // di form; server mengembalikan daftar peringatan untuk dikonfirmasi.
  const overrideMode = isEdit && isModeratorEditor && !isApproverEdit;
  // Edit moderator tanpa approval ulang.
  const isModeratorKeepEdit =
    isEdit && (editMode === "moderator" || (editMode === "revisi" && keepApproval));
  // Approval tidak diulang -> tanpa pilih template & TTD.
  const keepsApproval = isApproverEdit || isModeratorKeepEdit;
  // Item PO asli — dipakai ulang kalau PR asal dilepas lalu dipilih lagi,
  // supaya item lama tidak berubah jadi item baru (hapus + insert).
  const [editExistingItems, setEditExistingItems] = useState<any[]>([]);

  useEffect(() => {
    fetchUser();
    supabase
      .from("cabang")
      .select("id, nama_cabang")
      .eq("is_active", true)
      .order("nama_cabang")
      .then(({ data }) => setCabangOptions(data || []));
    if (editPoId) {
      loadEditPo(editPoId);
      return;
    }
    if (initialSoId) {
      setSourceTab("so");
      handleToggleSo({ id: initialSoId });
    }
  }, []);

  useEffect(() => {
    if (!soPopoverOpen) return;
    const run = async () => {
      let q = supabase
        .from("so_reguler")
        .select(
          "id, so_kode, so_status, so_tanggal, customer_po_no, customer:customers!customer_id(customer_name)",
        )
        .order("created_at", { ascending: false })
        .limit(30);
      // Override moderator: SO status apa pun bisa dipilih (peringatan).
      if (!overrideMode) q = q.in("so_status", ["open", "partial"]);
      // Cari utama by Nomor PO Customer, kode SO tetap ikut dicari.
      // Karakter , ( ) dibuang karena memecah sintaks filter .or().
      const term = debouncedSoSearch.replace(/[,()]/g, " ").trim();
      if (term)
        q = q.or(`customer_po_no.ilike.${orIlikePattern(term)},so_kode.ilike.${orIlikePattern(term)}`);
      const { data } = await q;
      setSoResults(data || []);
    };
    run();
  }, [debouncedSoSearch, soPopoverOpen, overrideMode]);

  const SO_SELECT =
    "id, so_kode, so_status, so_tanggal, customer_po_no, customer:customers!customer_id(customer_name), so_reguler_items(id, part_id, part_number, part_name, satuan, qty)";

  // Baris item PO untuk satu SO. Sisa dihitung tanpa PO yang sedang diedit;
  // item yang sudah ada di PO lama digabung (qty, harga, vendor, pajak).
  const buildSoRows = async (
    so: any,
    opts: {
      existingBySoItem?: Map<number, any>;
      defaultSelected: boolean;
      vendor?: PoVendorOption | null;
    },
  ): Promise<POItem[]> => {
    const soItems: any[] = [...(so.so_reguler_items || [])].sort(
      (a, b) => a.id - b.id,
    );
    const fulfillment = await fetchSoItemFulfillment(
      supabase,
      soItems.map((i) => i.id),
      editPoId ? { excludePoId: editPoId } : undefined,
    );
    const vendor = opts.vendor === undefined ? selectedVendor : opts.vendor;
    return soItems.map((i) => {
      const { sisaPo } = computeSoItemRemaining(i.qty, fulfillment.get(i.id));
      const base: POItem = {
        mr_id: null,
        pr_item_id: null,
        pr_id: null,
        pr_kode: "",
        so_item_id: i.id,
        so_id: so.id,
        so_kode: so.so_kode,
        qty_so: Number(i.qty) || 0,
        part_id: i.part_id,
        part_number: i.part_number,
        part_name: i.part_name,
        satuan: i.satuan,
        remaining: sisaPo,
        selected: opts.defaultSelected && sisaPo > 0,
        qty: sisaPo,
        harga: 0,
        vendor_id: vendor?.id ?? null,
        vendor: vendor ?? null,
      };
      const e = opts.existingBySoItem?.get(i.id);
      return e ? mergeExistingItem(base, e) : base;
    });
  };

  // Tambah / lepas SO dari PO (mirip pilih banyak PR).
  const handleToggleSo = async (soRef: { id: number; so_kode?: string }) => {
    setSoPopoverOpen(false);
    setSoSearch("");
    if (loadingSoIds.includes(soRef.id)) return;
    const isSelected = selectedSos.some((s) => s.id === soRef.id);
    if (isSelected) {
      const received = poItems.find(
        (i) => i.so_id === soRef.id && (i.qty_received || 0) > 0,
      );
      if (received) {
        if (!overrideMode) {
          toast.error(
            `SO ${soRef.so_kode || ""} tidak bisa dilepas: item ${received.part_number} sudah ada barang diterima.`,
          );
          return;
        }
        toast.warning(
          `Item ${received.part_number} sudah ada barang diterima: tidak dihapus, sisa qty-nya akan dibatalkan saat disimpan.`,
        );
      }
      setSelectedSos((prev) => prev.filter((s) => s.id !== soRef.id));
      setPoItems((prev) => prev.filter((i) => i.so_id !== soRef.id));
      setExpandedSoIds((prev) => prev.filter((id) => id !== soRef.id));
      return;
    }

    setLoadingSoIds((prev) => [...prev, soRef.id]);
    try {
      const { data: so } = await supabase
        .from("so_reguler")
        .select(SO_SELECT)
        .eq("id", soRef.id)
        .maybeSingle();
      if (!so) {
        toast.error("SO tidak ditemukan.");
        return;
      }
      if (so.so_status === "cancelled" || so.so_status === "completed") {
        if (!overrideMode) {
          toast.error(`SO ${so.so_kode} tidak bisa di-PO (status ${so.so_status}).`);
          return;
        }
        toast.warning(`SO ${so.so_kode} berstatus ${so.so_status} — tetap bisa dipakai (override).`);
      }
      const existingMap = new Map<number, any>(
        editExistingItems
          .filter((e: any) => e.so_item_id)
          .map((e: any) => [e.so_item_id, e]),
      );
      const rows = await buildSoRows(so, {
        existingBySoItem: existingMap,
        defaultSelected: true,
      });
      if (!rows.some((i) => i.remaining > 0 || i.po_item_id)) {
        if (!overrideMode) {
          toast.error(`Semua item SO ${so.so_kode} sudah di-PO / dikirim.`);
          return;
        }
        toast.warning(`Semua item SO ${so.so_kode} sudah di-PO / dikirim — centang manual item yang tetap ingin di-PO.`);
      }
      setSelectedSos((prev) =>
        prev.some((s) => s.id === so.id) ? prev : [...prev, so],
      );
      setPoItems((prev) => [...prev.filter((i) => i.so_id !== so.id), ...rows]);
      setExpandedSoIds((prev) => [...prev, so.id]);
    } catch (err) {
      console.error(err);
      toast.error("Gagal memuat item SO. Silakan coba lagi.");
    } finally {
      setLoadingSoIds((prev) => prev.filter((id) => id !== soRef.id));
    }
  };

  const toggleSoExpanded = (soId: number) =>
    setExpandedSoIds((prev) =>
      prev.includes(soId) ? prev.filter((id) => id !== soId) : [...prev, soId],
    );

  useEffect(() => {
    fetchApprovedPRs();
  }, [debouncedPrSearch, overrideMode]);

  useEffect(() => {
    if (!barangPopoverOpen) return;
    const run = async () => {
      setBarangLoading(true);
      let q = supabase
        .from("barang")
        .select("id, part_number, part_name, part_satuan")
        .is("deleted_at", null)
        .order("part_number")
        .limit(20);
      if (debouncedBarangSearch) {
        q = q.or(
          `part_number.ilike.${orIlikePattern(debouncedBarangSearch)},part_name.ilike.${orIlikePattern(debouncedBarangSearch)}`,
        );
      }
      const { data } = await q;
      setBarangResults(data || []);
      setBarangLoading(false);
    };
    run();
  }, [debouncedBarangSearch, barangPopoverOpen]);

  const handleAddBarang = (b: any) => {
    setBarangPopoverOpen(false);
    setBarangSearch("");
    if (
      poItems.some(
        (i) => i.part_id === b.id && poItemSource(i) === "non_pr",
      )
    ) {
      toast.info(`${b.part_number} sudah ada di daftar item Non-PR.`);
      return;
    }
    setPoItems((prev) => [
      ...prev,
      {
        mr_id: null,
        pr_item_id: null,
        pr_id: null,
        pr_kode: "",
        part_id: b.id,
        part_number: b.part_number,
        part_name: b.part_name,
        satuan: b.part_satuan,
        remaining: Number.POSITIVE_INFINITY,
        selected: true,
        qty: 1,
        harga: 0,
        vendor_id: selectedVendor?.id ?? null,
        vendor: selectedVendor,
      },
    ]);
  };

  const removeItem = (idx: number) => {
    const target = poItems[idx];
    if ((target?.qty_received || 0) > 0) {
      if (!overrideMode) {
        toast.error(
          `${target.part_number} sudah ada barang diterima, tidak bisa dihapus.`,
        );
        return;
      }
      toast.warning(
        `${target.part_number} sudah ada barang diterima: tidak dihapus, sisa qty-nya akan dibatalkan saat disimpan.`,
      );
    }
    setPoItems((prev) => prev.filter((_, i) => i !== idx));
  };

  const fetchUser = async () => {
    const {
      data: { user },
    } = await getSessionUser(supabase);
    if (!user) {
      router.push("/auth/login");
      return;
    }
    const { data: profile } = await supabase
      .from("profiles")
      .select("*, cabang(id, nama_cabang), user_roles(roles(name,label))")
      .eq("id", user.id)
      .single();
    if (!profile && isEdit) setEditAllowed(false);
    if (profile) {
      setUserProfile(profile);
      if (profile.cabang_id)
        setSoCabangId((prev) => prev || String(profile.cabang_id));
      // Edit/Revisi PO: moderator juga boleh mengubah harga (lihat
      // lib/po-revision.ts); buat PO baru tetap khusus purchasing.
      if (isEdit && editPoId) {
        const access = await getPoEditAccess(editPoId);
        setEditMode(access.mode);
        setCanKeepApproval(Boolean(access.canKeepApproval));
        setIsModeratorEditor(Boolean(access.isModerator));
        setKeepApproval(access.mode === "moderator");
        setPriceLocked(access.mode === "approver" && access.priceLocked);
        setEditDeniedReason(access.reason ?? null);
        setCanViewPrice(access.mode !== null && !access.priceLocked);
        setEditAllowed(access.mode !== null);
      } else {
        setCanViewPrice(canViewPOPrice(profile));
      }

      // Edit: template lokasi PO juga ditawarkan, selain lokasi editor.
      let poCabangId: number | null = null;
      if (editPoId) {
        const { data: poRow } = await supabase
          .from("pos")
          .select("cabang_id")
          .eq("id", editPoId)
          .maybeSingle();
        poCabangId = poRow?.cabang_id ?? null;
      }
      const cabangFilter = [profile.cabang_id, poCabangId]
        .filter(Boolean)
        .map((id) => `cabang_id.eq.${id}`)
        .join(",");
      const { data: templateData } = await supabase
        .from("approval_templates")
        .select(
          "*, steps:approval_template_steps(*, profiles(id, nama, email))",
        )
        .eq("type", "Purchase Order")
        .or(`${cabangFilter ? `${cabangFilter},` : ""}cabang_id.is.null`)
        .order("name");
      setTemplates(templateData || []);
      if (templateData && templateData.length > 0) {
        setSelectedTemplateId(templateData[0].id.toString());
      }
    }
  };

  const fetchApprovedPRs = async () => {
    setLoading(true);
    let query = supabase
      .from("prs")
      .select(
        "id, pr_kode, pr_status, pr_convert_status, pr_tanggal, cabang(nama_cabang), profiles(nama)",
      )
      .order("created_at", { ascending: false })
      .limit(50);
    // PR Konsinyasi di-PO lewat Rekonsil (FIFO), bukan dari form ini.
    // Override moderator: PR status / jenis apa pun bisa dipilih (peringatan).
    if (!overrideMode)
      query = query.eq("pr_status", "approved").neq("pr_jenis", "konsinyasi");

    if (debouncedPrSearch) {
      query = query.ilike("pr_kode", `%${debouncedPrSearch}%`);
    }

    const { data } = await query;
    setPrs(data || []);
    setLoading(false);
  };

  // Hitung qty yang sudah terpakai di PO lain (belum rejected) per pr_item,
  // termasuk link manual dari PO Non-PR.
  const fetchConvertedMap = async (prItemIds: number[]) => {
    const converted = await fetchPrItemConvertedQty(supabase, prItemIds, {
      excludePoId: editPoId,
    });
    return Object.fromEntries(converted) as Record<number, number>;
  };

  // Item PR jadi baris PO. existingByPrItemId (mode edit): item PO lama
  // ditumpuk di atas baris PR-nya supaya id, qty, harga & qty diterima ikut.
  const loadPrItems = async (
    pr: any,
    existingByPrItemId?: Map<number, any>,
    vendorId?: number | null,
  ): Promise<POItem[]> => {
    // Note: pr_items has no harga column; user enters harga in step 2
    const { data: items, error } = await supabase
      .from("pr_items")
      .select("id, mr_id, part_id, part_number, part_name, satuan, qty, status")
      .eq("pr_id", pr.id)
      .order("created_at");
    if (error) throw error;

    // Item PR yang ditolak approver tidak bisa di-PO (override moderator:
    // tetap ditampilkan, server mencatat peringatan).
    const usable = (items || []).filter(
      (i: any) =>
        i.status !== "rejected" ||
        overrideMode ||
        existingByPrItemId?.has(i.id),
    );
    const prItemIds = usable.map((i: any) => i.id);
    const convertedMap = await fetchConvertedMap(prItemIds);

    return usable.map((item: any) => {
      const remaining = Math.max(0, item.qty - (convertedMap[item.id] || 0));
      const base: POItem = {
        mr_id: item.mr_id,
        pr_item_id: item.id,
        pr_id: pr.id,
        pr_kode: pr.pr_kode,
        part_id: item.part_id,
        part_number: item.part_number,
        part_name: item.part_name,
        satuan: item.satuan,
        qty_pr: Number(item.qty) || 0,
        remaining,
        selected: remaining > 0,
        qty: remaining,
        harga: 0,
        vendor_id: vendorId ?? selectedVendor?.id ?? null,
      };
      const existing = existingByPrItemId?.get(item.id);
      return existing ? mergeExistingItem(base, existing) : base;
    });
  };

  const handleTogglePR = async (pr: any) => {
    // Item PR masih dimuat: abaikan klik supaya PR tidak dobel dan item
    // tidak "yatim" (PR sudah dilepas tapi item-nya baru masuk).
    if (loadingPrIds.includes(pr.id)) return;
    const isSelected = selectedPrs.some((p) => p.id === pr.id);
    if (isSelected) {
      const received = poItems.find(
        (i) => i.pr_id === pr.id && (i.qty_received || 0) > 0,
      );
      if (received) {
        if (!overrideMode) {
          toast.error(
            `PR ${pr.pr_kode} tidak bisa dilepas: item ${received.part_number} sudah ada barang diterima.`,
          );
          return;
        }
        toast.warning(
          `Item ${received.part_number} sudah ada barang diterima: tidak dihapus, sisa qty-nya akan dibatalkan saat disimpan.`,
        );
      }
      setSelectedPrs((prev) => prev.filter((p) => p.id !== pr.id));
      setPoItems((prev) => prev.filter((i) => i.pr_id !== pr.id));
      return;
    }

    const unselect = () =>
      setSelectedPrs((prev) => prev.filter((p) => p.id !== pr.id));
    setSelectedPrs((prev) =>
      prev.some((p) => p.id === pr.id) ? prev : [...prev, pr],
    );
    setLoadingPrIds((prev) => [...prev, pr.id]);
    try {
      const existingMap = new Map(
        editExistingItems
          .filter((e: any) => e.pr_item_id)
          .map((e: any) => [e.pr_item_id, e]),
      );
      const newItems = await loadPrItems(pr, existingMap);
      if (newItems.length === 0) {
        unselect();
        toast.error(
          `PR ${pr.pr_kode} tidak punya item yang bisa di-PO (semua item ditolak approver).`,
        );
        return;
      }
      if (!newItems.some((i) => i.remaining > 0 || i.po_item_id)) {
        if (!overrideMode) {
          unselect();
          toast.error(`Semua item PR ${pr.pr_kode} sudah di-PO penuh.`);
          return;
        }
        toast.warning(
          `Semua item PR ${pr.pr_kode} sudah di-PO penuh — centang manual item yang tetap ingin di-PO.`,
        );
      }
      setPoItems((prev) => [
        ...prev.filter((i) => i.pr_id !== pr.id),
        ...newItems,
      ]);
      setExpandedPrIds((prev) => [...prev, pr.id]);
    } catch (err) {
      console.error(err);
      unselect();
      toast.error(`Gagal memuat item PR ${pr.pr_kode}. Silakan coba lagi.`);
    } finally {
      setLoadingPrIds((prev) => prev.filter((id) => id !== pr.id));
    }
  };

  const togglePrExpanded = (prId: number) =>
    setExpandedPrIds((prev) =>
      prev.includes(prId) ? prev.filter((id) => id !== prId) : [...prev, prId],
    );

  const vendorOf = (row: any): PoVendorOption | null => {
    const v = Array.isArray(row?.vendors) ? row.vendors[0] : row?.vendors;
    return v ? { id: v.id ?? row.vendor_id, vendor_name: v.vendor_name, vendor_no: v.vendor_no } : null;
  };

  const itemTaxFields = (row: any) => {
    const t = itemTaxFromRow(row);
    return { item_ppn_rate: t.ppnRate, item_pph_type: t.pphType, item_pph_rate: t.pphRate };
  };

  const mergeExistingItem = (base: POItem, existing: any): POItem => ({
    ...base,
    po_item_id: existing.id,
    qty_received: Number(existing.qty_received) || 0,
    qty_cancelled: Number(existing.qty_cancelled) || 0,
    selected: true,
    qty: Number(existing.qty) || 0,
    harga: Number(existing.harga) || 0,
    vendor_id: existing.vendor_id ?? base.vendor_id,
    vendor: vendorOf(existing) ?? base.vendor ?? null,
    ...itemTaxFields(existing),
    // Sisa sudah tidak menghitung PO ini sendiri; data legacy yang melebihi
    // sisa tetap boleh dipertahankan.
    remaining: Math.max(base.remaining, Number(existing.qty) || 0),
  });

  const existingToItem = (existing: any, prKode = ""): POItem => ({
    mr_id: existing.mr_id ?? null,
    pr_item_id: existing.pr_item_id ?? null,
    pr_id: existing.pr_items?.pr_id ?? null,
    pr_kode: prKode,
    so_item_id: existing.so_item_id ?? null,
    part_id: existing.part_id,
    part_number: existing.part_number,
    part_name: existing.part_name,
    satuan: existing.satuan,
    remaining: Number.POSITIVE_INFINITY,
    selected: true,
    qty: Number(existing.qty) || 0,
    harga: Number(existing.harga) || 0,
    vendor_id: existing.vendor_id ?? null,
    vendor: vendorOf(existing),
    ...itemTaxFields(existing),
    po_item_id: existing.id,
    qty_received: Number(existing.qty_received) || 0,
    qty_cancelled: Number(existing.qty_cancelled) || 0,
  });

  const loadEditPo = async (poId: number) => {
    setEditLoading(true);
    try {
      const { data: po } = await supabase
        .from("pos")
        .select(
          "*, cabang(nama_cabang)",
        )
        .eq("id", poId)
        .maybeSingle();
      if (!po) {
        setEditPo(null);
        return;
      }
      const { data: rows } = await supabase
        .from("po_items")
        .select(
          "id, part_id, part_number, part_name, satuan, qty, qty_received, qty_cancelled, harga, vendor_id, mr_id, pr_item_id, so_item_id, item_ppn_rate, item_pph_type, item_pph_rate, vendors(id, vendor_name, vendor_no), pr_items(id, pr_id, prs(pr_kode))",
        )
        .eq("po_id", poId)
        .order("id");
      const existing = rows || [];
      setEditExistingItems(existing);

      // Header
      setIsOutstanding(Boolean(po.po_is_outstanding));
      if (po.cabang_id) setSoCabangId(String(po.cabang_id));
      setPoKode(po.po_kode || "");
      setPoTanggal(po.po_tanggal || toYmdLocal());
      setPoEstimasi(po.po_estimasi || "");
      const term = po.po_payment_term || "";
      setPoPaymentTerm(term);
      setPaymentTermCustom(Boolean(term) && !PAYMENT_TERM_PRESETS.includes(term));
      setPoKeterangan(po.po_keterangan || "");
      setPoCurrency((po.po_currency || "IDR") as PoCurrency);
      setPrReferensi(po.po_pr_referensi || "");
      setTaxMode(normalizePoTaxMode(po.po_tax_mode));
      setHargaTermasukPajak(Boolean(po.po_harga_termasuk_pajak));
      setPpnMode(po.po_ppn_mode === "percent" ? "percent" : "amount");
      setPpnRate(Number(po.po_ppn_rate) || 0);
      setPpnAmountManual(Number(po.po_ppn_amount) || 0);
      setDiskonMode(po.po_diskon_mode === "percent" ? "percent" : "amount");
      setDiskonValue(Number(po.po_diskon_value) || 0);
      setOngkir(Number(po.po_ongkir) || 0);
      setPphType(po.po_pph_type || "");
      setPphMode(po.po_pph_mode === "percent" ? "percent" : "amount");
      setPphRate(Number(po.po_pph_rate) || 0);
      setPphAmountManual(Number(po.po_pph_amount) || 0);

      const vendorRow = existing.find((i: any) => i.vendors)?.vendors;
      const vendor = Array.isArray(vendorRow) ? vendorRow[0] : vendorRow;
      if (vendor) setSelectedVendor(vendor);
      const vendorIds = new Set(
        existing.map((i: any) => i.vendor_id).filter((id: any) => id != null),
      );
      setVendorMode(vendorIds.size > 1 ? "item" : "single");

      // Item. Satu PO boleh campur sumber (2026-12-10): item PR dimuat per
      // PR (baris PR yang bukan bagian PO lama tidak tercentang), item SO
      // per SO, sisanya (Non-PR / PR-SO yang sudah hilang) apa adanya.
      const jenis = po.po_jenis || "reguler";
      setSourceTab(jenis === "so" ? "so" : jenis === "non_pr" ? "non_pr" : "pr");
      let nextItems: POItem[] = [];
      if (po.po_is_outstanding) {
        nextItems = existing.map((e: any) => {
          const pri = Array.isArray(e.pr_items) ? e.pr_items[0] : e.pr_items;
          const pr = Array.isArray(pri?.prs) ? pri.prs[0] : pri?.prs;
          return existingToItem(e, pr?.pr_kode || "");
        });
      } else {
        // --- PR
        const prIds = Array.from(
          new Set(
            existing
              .map((e: any) => e.pr_items?.pr_id)
              .filter((id: any): id is number => Boolean(id)),
          ),
        );
        const { data: prRows } = prIds.length
          ? await supabase
              .from("prs")
              .select(
                "id, pr_kode, pr_status, pr_convert_status, pr_tanggal, cabang(nama_cabang), profiles(nama)",
              )
              .in("id", prIds)
          : { data: [] as any[] };
        const prList = (prRows || []).sort(
          (a: any, b: any) => prIds.indexOf(a.id) - prIds.indexOf(b.id),
        );
        setSelectedPrs(prList);
        const byPrItem = new Map(
          existing
            .filter((e: any) => e.pr_item_id)
            .map((e: any) => [e.pr_item_id, e]),
        );
        for (const pr of prList) {
          const rowsForPr = await loadPrItems(pr, byPrItem, vendor?.id ?? null);
          // Baris PR yang bukan bagian PO lama jangan otomatis tercentang.
          nextItems.push(
            ...rowsForPr.map((r) => (r.po_item_id ? r : { ...r, selected: false })),
          );
        }

        // --- SO (SO utama dulu)
        const soItemIds = existing
          .map((e: any) => e.so_item_id)
          .filter((id: any): id is number => Boolean(id));
        const { data: soItemRows } = soItemIds.length
          ? await supabase.from("so_reguler_items").select("id, so_id").in("id", soItemIds)
          : { data: [] as any[] };
        const soIds = Array.from(
          new Set<number>(
            [po.so_id, ...(soItemRows || []).map((r: any) => r.so_id)]
              .filter(Boolean)
              .map(Number),
          ),
        );
        const { data: soRows } = soIds.length
          ? await supabase.from("so_reguler").select(SO_SELECT).in("id", soIds)
          : { data: [] as any[] };
        const soList = (soRows || []).sort(
          (a: any, b: any) => soIds.indexOf(a.id) - soIds.indexOf(b.id),
        );
        setSelectedSos(soList);
        setExpandedSoIds(soList.map((so: any) => so.id));
        const bySoItem = new Map<number, any>(
          existing
            .filter((e: any) => e.so_item_id)
            .map((e: any) => [e.so_item_id, e]),
        );
        for (const so of soList) {
          // Item SO yang bukan bagian PO lama jangan otomatis tercentang.
          nextItems.push(
            ...(await buildSoRows(so, {
              existingBySoItem: bySoItem,
              defaultSelected: false,
              vendor: vendor ?? null,
            })),
          );
        }

        // --- Non-PR + item yang PR/SO-nya sudah tidak ada: apa adanya.
        const covered = new Set(nextItems.map((i) => i.po_item_id));
        nextItems.push(
          ...existing
            .filter((e: any) => !covered.has(e.id))
            .map((e: any) => existingToItem(e)),
        );
      }
      setPoItems(nextItems);
      setEditPo(po);
    } finally {
      setEditLoading(false);
    }
  };

  const toggleItemSelected = (idx: number, checked: boolean) => {
    const target = poItems[idx];
    if (!checked && (target?.qty_received || 0) > 0) {
      if (!overrideMode) {
        toast.error(
          `${target.part_number} sudah ada barang diterima, tidak bisa dikeluarkan dari PO.`,
        );
        return;
      }
      toast.warning(
        `${target.part_number} sudah ada barang diterima: tidak dihapus, sisa qty-nya akan dibatalkan saat disimpan.`,
      );
    }
    setPoItems((prev) =>
      prev.map((item, i) =>
        i === idx ? { ...item, selected: checked } : item,
      ),
    );
  };

  const toggleAllItems = (checked: boolean) => {
    setPoItems((prev) =>
      prev.map((item) =>
        overrideMode ||
        (item.remaining > 0 && (checked || !(item.qty_received || 0)))
          ? { ...item, selected: checked }
          : item,
      ),
    );
  };

  const updateItemQty = (idx: number, qty: number) => {
    setPoItems((prev) =>
      prev.map((item, i) =>
        i === idx
          ? {
              ...item,
              // Override moderator: tanpa batas sisa / qty diterima.
              qty: overrideMode
                ? Math.max(0, Math.floor(qty))
                : Math.max(
                    item.qty_received || 0,
                    Math.min(qty, item.remaining),
                  ),
            }
          : item,
      ),
    );
  };

  const updateItemField = (index: number, field: keyof POItem, value: any) => {
    setPoItems((prev) =>
      prev.map((item, i) => (i === index ? { ...item, [field]: value } : item)),
    );
  };

  // Vendor dokumen: mode satu vendor -> berlaku ke semua item; mode per item
  // -> jadi vendor default item baru & item yang vendornya masih kosong.
  const handleVendorSelect = (vendor: PoVendorOption) => {
    setSelectedVendor(vendor);
    setPoItems((prev) =>
      prev.map((item) =>
        vendorMode === "single" || !item.vendor_id
          ? { ...item, vendor_id: vendor.id, vendor }
          : item,
      ),
    );
  };

  const applyVendorToAll = () => {
    if (!selectedVendor) return;
    setPoItems((prev) =>
      prev.map((item) => ({ ...item, vendor_id: selectedVendor.id, vendor: selectedVendor })),
    );
    toast.success(`Vendor ${selectedVendor.vendor_name} diterapkan ke semua item.`);
  };

  const switchVendorMode = async (next: "single" | "item") => {
    if (next === vendorMode) return;
    if (next === "single") {
      const distinct = new Set(
        poItems.filter((i) => i.selected && i.vendor_id).map((i) => i.vendor_id),
      );
      if (
        distinct.size > 1 &&
        !(await confirm({
          title: "Samakan vendor semua item?",
          description:
            "Item punya vendor berbeda-beda. Kembali ke satu vendor akan menyamakan semua item ke vendor dokumen.",
          confirmText: "Samakan",
        }))
      )
        return;
      if (selectedVendor) {
        setPoItems((prev) =>
          prev.map((item) => ({ ...item, vendor_id: selectedVendor.id, vendor: selectedVendor })),
        );
      }
    }
    setVendorMode(next);
  };

  const updateItemVendor = (idx: number, vendor: PoVendorOption) =>
    setPoItems((prev) =>
      prev.map((item, i) => (i === idx ? { ...item, vendor_id: vendor.id, vendor } : item)),
    );

  const itemTaxOf = (item: POItem): PoItemTax =>
    normalizeItemTax({
      ppnRate: item.item_ppn_rate,
      pphType: item.item_pph_type,
      pphRate: item.item_pph_rate,
    });

  const withItemTax = (item: POItem, tax: PoItemTax): POItem => ({
    ...item,
    item_ppn_rate: tax.ppnRate,
    item_pph_type: tax.pphType,
    item_pph_rate: tax.pphRate,
  });

  const updateItemTax = (idx: number, tax: PoItemTax) =>
    setPoItems((prev) => prev.map((item, i) => (i === idx ? withItemTax(item, tax) : item)));

  // Atur pajak semua item terpilih sekaligus.
  const applyTaxToSelected = (tax: PoItemTax) => {
    setPoItems((prev) => prev.map((item) => (item.selected ? withItemTax(item, tax) : item)));
    toast.success("Pajak diterapkan ke semua item terpilih.");
  };

  const switchTaxMode = (next: PoTaxMode) => {
    if (next === taxMode) return;
    // Pindah ke per item: tarif dokumen yang sudah diisi jadi titik awal tiap
    // item yang belum punya pajak (supaya tidak mulai dari nol).
    if (next === "item") {
      const seed = normalizeItemTax({
        ppnRate: ppnMode === "percent" ? ppnRate : 0,
        pphType: pphType || null,
        pphRate: pphMode === "percent" ? pphRate : 0,
      });
      if (seed.ppnRate > 0 || seed.pphType) {
        setPoItems((prev) =>
          prev.map((item) => {
            const t = itemTaxOf(item);
            return t.ppnRate > 0 || t.pphType ? item : withItemTax(item, seed);
          }),
        );
      }
    }
    setTaxMode(next);
  };

  const totalNilai = poItems
    .filter((it) => it.selected)
    .reduce((sum, it) => sum + it.qty * it.harga, 0);

  const poTax = computePoTotals({
    taxMode,
    items: poItems
      .filter((it) => it.selected)
      .map((it) => ({ subtotal: it.qty * it.harga, ...itemTaxOf(it) })),
    subtotal: totalNilai,
    diskonMode,
    diskonValue,
    hargaTermasukPajak,
    ppnMode,
    ppnRate,
    ppnAmountManual,
    ongkir,
    pphMode,
    pphRate: pphType ? pphRate : 0,
    pphAmountManual: pphType ? pphAmountManual : 0,
  });

  // Baris PPN/PPh di ringkasan langkah 3 (format sama dgn detail PO).
  const { ppnLines: summaryPpnLines, pphLines: summaryPphLines } = getPoTaxLines(
    {
      po_ppn_mode: ppnMode,
      po_ppn_rate: ppnRate,
      po_ppn_amount: ppnAmountManual,
      po_pph_type: pphType || null,
      po_pph_mode: pphMode,
      po_pph_rate: pphRate,
    },
    poTax,
  );

  const selectableItemCount = poItems.filter(
    (it) => overrideMode || it.remaining > 0,
  ).length;
  const allItemsSelected =
    selectableItemCount > 0 &&
    poItems
      .filter((it) => overrideMode || it.remaining > 0)
      .every((it) => it.selected);

  // Komposisi sumber item terpilih (PO campuran).
  const chosenItems = poItems.filter((i) => i.selected);
  const sourceCount = (src: PoItemSource) =>
    chosenItems.filter((i) => poItemSource(i) === src).length;
  const hasSoItems = sourceCount("so") > 0;
  const hasPrItems = sourceCount("pr") > 0;
  // Item tanpa PR & SO. PO Outstanding: item "belum PR", bukan Non-PR.
  const hasFreeItems = !isOutstanding && sourceCount("non_pr") > 0;
  const derivedJenis = isOutstanding
    ? "reguler"
    : derivePoJenis(chosenItems);
  const sourceSummary = isOutstanding
    ? "PO Outstanding"
    : [
        hasPrItems
          ? `PR ${Array.from(
              new Set(
                chosenItems
                  .filter((i) => poItemSource(i) === "pr")
                  .map((i) => i.pr_kode)
                  .filter(Boolean),
              ),
            ).join(", ")}`
          : null,
        hasSoItems
          ? `SO ${Array.from(
              new Set(
                chosenItems
                  .filter((i) => poItemSource(i) === "so")
                  .map((i) => i.so_kode)
                  .filter(Boolean),
              ),
            ).join(", ")}`
          : null,
        hasFreeItems
          ? `Non-PR${prReferensi.trim() ? ` (Ref: ${prReferensi.trim()})` : ""}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ") || "-";

  // Alasan tombol "Lanjut" di langkah 1 belum aktif.
  const step1Blocker =
    loadingPrIds.length > 0
      ? "Tunggu, item PR sedang dimuat..."
      : loadingSoIds.length > 0
        ? "Tunggu, item SO sedang dimuat..."
        : chosenItems.length === 0
          ? "Pilih minimal satu item (dari PR, SO, atau Non-PR)."
          : hasSoItems && !soCabangId && !overrideMode
            ? "Pilih gudang penerima untuk item SO (tab SO Reguler)."
            : null;

  // Peringatan per baris untuk override moderator (batasan yang dilanggar).
  const rowWarnings = (item: POItem): string[] => {
    if (!overrideMode || !item.selected) return [];
    const w: string[] = [];
    if (Number.isFinite(item.remaining) && item.qty > item.remaining)
      w.push(`Melebihi sisa ${item.remaining}`);
    if (item.qty < (item.qty_received || 0)) w.push("Di bawah qty diterima");
    if ((item.qty_cancelled || 0) > 0) w.push("Item sudah dibatalkan");
    if (!isOutstanding && !(item.harga > 0)) w.push("Harga 0");
    if (!item.vendor_id) w.push("Tanpa vendor");
    return w;
  };

  const handleSubmit = () => {
    const chosen = poItems.filter((i) => i.selected && i.qty > 0);
    if (!poKode.trim()) return toast.error("Kode PO wajib diisi");
    if (loadingSoIds.length > 0 || loadingPrIds.length > 0)
      return toast.error("Tunggu, item sedang dimuat...");
    if (hasSoItems && !soCabangId && !overrideMode)
      return toast.error("Pilih gudang penerima untuk item SO");
    if (chosen.length === 0)
      return toast.error("Tidak ada item terpilih untuk diproses ke PO");
    if (keepsApproval) {
      // Edit approver / moderator: approval tidak diulang -> tanpa template & TTD.
      if (!revisionReason.trim()) return toast.error("Alasan edit wajib diisi");
      if (priceLocked && chosen.some((i) => !i.po_item_id))
        return toast.error(
          "Approver tanpa akses harga tidak bisa menambah item baru. Minta purchasing untuk menambah item.",
        );
      // Override moderator: vendor/harga kosong jadi peringatan dari server.
      if (overrideMode) {
        void submitEdit([], "moderator");
        return;
      }
      if (vendorMode === "single" && !selectedVendor)
        return toast.error("Pilih vendor untuk PO ini.");
      const noVendorItems = chosen.filter((item) => !item.vendor_id);
      if (noVendorItems.length > 0) {
        return toast.error(
          `Vendor wajib diisi untuk: ${noVendorItems.map((i) => i.part_number).join(", ")}`,
        );
      }
      void submitEdit([], isApproverEdit ? "approver" : "moderator");
      return;
    }
    if (!selectedTemplateId) return toast.error("Pilih Alur Approval");
    if (!templates.find((t) => t.id.toString() === selectedTemplateId))
      return toast.error("Template approval tidak valid");
    if (!canViewPrice) {
      return toast.error(
        isEdit
          ? "Hanya purchasing atau moderator yang bisa mengedit PO."
          : "Hanya user dengan akses harga yang bisa membuat PO.",
      );
    }
    if (isEdit && !revisionReason.trim())
      return toast.error("Alasan revisi wajib diisi");
    // Override moderator: vendor/harga kosong jadi peringatan dari server.
    if (overrideMode) {
      setIsSignatureOpen(true);
      return;
    }
    if (vendorMode === "single" && !selectedVendor)
      return toast.error("Pilih vendor untuk PO ini.");
    const noVendor = chosen.filter((item) => !item.vendor_id);
    if (noVendor.length > 0) {
      return toast.error(
        `Vendor wajib diisi untuk: ${noVendor.map((i) => i.part_number).join(", ")}`,
      );
    }
    // PO Outstanding (import ERP) boleh mempertahankan harga 0 dari ERP.
    const incomplete = chosen.filter((item) =>
      isOutstanding ? item.harga < 0 : !(item.harga > 0),
    );
    if (incomplete.length > 0) {
      return toast.error(
        `Harga wajib diisi untuk: ${incomplete
          .map((i) => i.part_number)
          .join(", ")}`,
      );
    }
    setIsSignatureOpen(true);
  };

  // Mode pajak dokumen: tarif item dikosongkan supaya data tidak menyesatkan.
  const itemTaxPayload = (i: POItem) => {
    const t = taxMode === "item" ? itemTaxOf(i) : normalizeItemTax(null);
    return { item_ppn_rate: t.ppnRate, item_pph_type: t.pphType, item_pph_rate: t.pphRate };
  };

  // Simpan Edit/Revisi PO. mode "approver": approval tidak diulang (server
  // memakai approvals dari DB), harga dikunci kalau approver tanpa akses harga.
  const submitEdit = async (
    approvalData: any[],
    mode: "revisi" | "approver" | "moderator",
    acknowledgeWarnings = false,
  ): Promise<void> => {
    if (!editPoId) return;
    const headerPayload = {
      po_tanggal: poTanggal,
      po_currency: poCurrency,
      po_tax_mode: taxMode,
      po_harga_termasuk_pajak: hargaTermasukPajak,
      po_ppn_mode: ppnMode,
      po_ppn_rate: ppnRate,
      po_ppn_amount: ppnAmountManual,
      po_diskon_mode: diskonMode,
      po_diskon_value: diskonValue,
      po_ongkir: ongkir,
      po_pph_type: pphType || null,
      po_pph_mode: pphMode,
      po_pph_rate: pphType ? pphRate : 0,
      po_pph_amount: pphType ? pphAmountManual : 0,
    };
    setSubmitting(true);
    try {
      const result = await revisePurchaseOrder(editPoId, {
        ...headerPayload,
        mode,
        reason: revisionReason.trim(),
        po_kode: poKode,
        po_estimasi: poEstimasi || null,
        po_payment_term: poPaymentTerm || null,
        po_keterangan: poKeterangan || null,
        po_pr_referensi: hasFreeItems ? prReferensi.trim() || null : null,
        // Gudang/lokasi PO: dikirim kalau diganti manual, atau PO belum punya
        // gudang padahal ada item SO.
        cabang_id:
          soCabangId && (cabangTouched || (hasSoItems && !editPo?.cabang_id))
            ? Number(soCabangId)
            : null,
        acknowledge_warnings: acknowledgeWarnings,
        approvals: approvalData,
        items: poItems
          .filter((i) => i.selected && i.qty > 0)
          .map((i) => ({
            po_item_id: i.po_item_id ?? null,
            mr_id: i.mr_id,
            pr_item_id: i.pr_item_id,
            pr_id: i.pr_id,
            so_item_id: i.so_item_id ?? null,
            part_id: i.part_id,
            part_number: i.part_number,
            part_name: i.part_name,
            satuan: i.satuan,
            qty: i.qty,
            harga: i.harga,
            vendor_id: i.vendor_id,
            ...itemTaxPayload(i),
          })),
      });
      if (result.needsConfirmation) {
        setSubmitting(false);
        const ok = await confirm({
          title: `Override moderator — ${result.warnings.length} peringatan`,
          description: (
            <span className="block space-y-2 text-left">
              <span className="block">
                Perubahan ini melewati batasan berikut. Tetap simpan? Semua
                peringatan dicatat di Riwayat PO &amp; Riwayat Moderator Edit.
              </span>
              <span className="block max-h-72 overflow-y-auto rounded-md border border-warning/40 bg-warning/10 p-2">
                {result.warnings.map((w, idx) => (
                  <span
                    key={idx}
                    className="block text-[11px] font-semibold text-warning leading-relaxed"
                  >
                    • {w}
                  </span>
                ))}
              </span>
            </span>
          ),
          confirmText: "Tetap Simpan",
          destructive: true,
        });
        if (ok) await submitEdit(approvalData, mode, true);
        return;
      }
      if (result.success) {
        toast.success(
          mode === "revisi"
            ? `PO berhasil direvisi (Rev. ${result.revision}). Approval diulang dari awal.`
            : `PO berhasil diedit (Rev. ${result.revision}). Approval tidak diulang.`,
        );
        if (result.warning) toast.warning(result.warning);
        router.push(`/po/${editPoId}`);
      } else {
        toast.error(result.error || "Gagal menyimpan revisi PO");
      }
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmSignature = async (signature: {
    id: string;
    image_url: string;
    label: string;
  }) => {
    const template = templates.find(
      (t) => t.id.toString() === selectedTemplateId,
    )!;
    const sortedSteps = [...(template.steps || [])].sort(
      (a: any, b: any) => a.step_order - b.step_order,
    );
    const approvalData = sortedSteps.map((step: any, idx: number) => {
      const isFirst = idx === 0;
      const isRequester = step.approver_type === "requester";
      const profile = isRequester ? userProfile : step.profiles;
      return {
        type: isRequester ? "Requester" : profile?.nama || "Approver",
        status: isFirst ? "approved" : "pending",
        userid: profile?.id || "",
        nama: profile?.nama || "Unknown",
        email: profile?.email || "",
        level: step.step_order,
        processed_at: isFirst ? new Date().toISOString() : null,
        signature_url: isFirst ? signature.image_url : null,
        notes: null,
        snapshot: isFirst
          ? {
              nama: userProfile.nama,
              email: userProfile.email,
              lokasi: userProfile.cabang?.nama_cabang,
            }
          : null,
      };
    });

    if (isEdit && editPoId) {
      await submitEdit(approvalData, "revisi");
      return;
    }

    setSubmitting(true);
    try {
      const result = await createPurchaseOrder({
        po_kode: poKode,
        cabang_id: userProfile?.cabang_id,
        po_pic: userProfile?.nama || "",
        po_pic_id: userProfile?.id || "",
        po_tanggal: poTanggal,
        po_estimasi: poEstimasi || undefined,
        po_payment_term: poPaymentTerm || undefined,
        po_keterangan: poKeterangan || undefined,
        po_currency: poCurrency,
        po_tax_mode: taxMode,
        po_harga_termasuk_pajak: hargaTermasukPajak,
        po_ppn_mode: ppnMode,
        po_ppn_rate: ppnRate,
        po_ppn_amount: ppnAmountManual,
        po_diskon_mode: diskonMode,
        po_diskon_value: diskonValue,
        po_ongkir: ongkir,
        po_pph_type: pphType || null,
        po_pph_mode: pphMode,
        po_pph_rate: pphType ? pphRate : 0,
        po_pph_amount: pphType ? pphAmountManual : 0,
        // Jenis diturunkan dari item (server menghitung ulang).
        po_jenis: derivedJenis,
        po_pr_referensi: hasFreeItems ? prReferensi.trim() || undefined : undefined,
        // SO utama + semua SO yang dipilih (server memvalidasi per item).
        so_id: hasSoItems ? selectedSos[0]?.id : undefined,
        so_ids: hasSoItems ? selectedSos.map((so) => so.id) : undefined,
        so_cabang_id: hasSoItems ? Number(soCabangId) : undefined,
        approvals: approvalData,
        items: poItems
          .filter((i) => i.selected && i.qty > 0)
          .map((i) => ({
            mr_id: i.mr_id,
            pr_item_id: i.pr_item_id,
            pr_id: i.pr_id,
            so_item_id: i.so_item_id ?? null,
            part_id: i.part_id,
            part_number: i.part_number,
            part_name: i.part_name,
            satuan: i.satuan,
            qty: i.qty,
            harga: i.harga,
            vendor_id: i.vendor_id,
            ...itemTaxPayload(i),
          })),
      });

      if (result.success) {
        toast.success("Purchase Order berhasil dibuat");
        router.push("/po");
      } else {
        toast.error(result.error || "Gagal membuat PO");
      }
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const formatCurrency = (n: number) => formatPoMoney(n, poCurrency);

  const handleCurrencyChange = (next: PoCurrency) => {
    setPoCurrency(next);
  };

  if (isEdit && (editLoading || editAllowed === null)) {
    return (
      <div className="col-span-12 flex items-center justify-center min-h-[50vh]">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (isEdit && (!editPo || !editAllowed)) {
    return (
      <Content>
        <div className="flex flex-col items-center justify-center gap-4 py-12 text-center">
          <AlertCircle className="h-10 w-10 text-muted-foreground/40" />
          <p className="font-bold text-foreground uppercase">
            {!editPo
              ? "Purchase Order tidak ditemukan"
              : editDeniedReason ||
                "Hanya approver PO, purchasing, atau moderator yang dapat mengedit PO"}
          </p>
          <Link href={editPo ? `/po/${editPoId}` : "/po"}>
            <Button variant="outline" className="gap-2">
              <ArrowLeft className="h-4 w-4" /> Kembali
            </Button>
          </Link>
        </div>
      </Content>
    );
  }

  const nextRevision = (Number(editPo?.po_revision) || 0) + 1;

  return (
    <>
      {confirmDialog}
      {/* Header */}
      <Content>
        <div className="flex items-center gap-3">
          <Link href={isEdit ? `/po/${editPoId}` : "/po"}>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 rounded-full"
            >
              <ArrowLeft className="h-4 w-4" />
            </Button>
          </Link>
          <div className="h-10 w-10 bg-primary rounded flex items-center justify-center shadow-sm text-primary-foreground">
            <ShoppingCart className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-foreground tracking-tight uppercase">
              {isEdit
                ? `Edit Purchase Order — ${editPo?.po_kode}`
                : "Buat Purchase Order"}
            </h1>
            <p className="text-[10px] text-muted-foreground font-bold uppercase mt-1">
              {step === 1
                ? isOutstanding
                  ? "Langkah 1 dari 3 — Item (PO Outstanding)"
                  : "Langkah 1 dari 3 — Pilih Item (PR / SO / Non-PR, bisa dicampur)"
                : step === 2
                  ? "Langkah 2 dari 3 — Tentukan Vendor & Harga"
                  : "Langkah 3 dari 3 — Isi Informasi PO"}
            </p>
          </div>
        </div>
      </Content>

      {isApproverEdit && (
        <Content>
          <div className="rounded-lg border border-primary/40 bg-primary/10 px-3 py-2.5 flex items-start gap-2">
            <History className="h-4 w-4 text-primary shrink-0 mt-0.5" />
            <p className="text-[11px] font-semibold text-primary leading-relaxed">
              Edit sebagai approver (akan jadi Rev. {nextRevision}). PO belum
              punya Receive Item, jadi masih bisa diubah.{" "}
              <strong>Status approval tidak diulang</strong> — perubahan
              tercatat di Riwayat PO dan PIC + approver lain mendapat
              notifikasi.
              {priceLocked &&
                " Harga, pajak, diskon, ongkir, dan mata uang dikunci (khusus purchasing); item baru tidak bisa ditambahkan."}
            </p>
          </div>
        </Content>
      )}

      {isEdit && (editMode === "moderator" || (editMode === "revisi" && canKeepApproval) || overrideMode) && (
        <Content>
          <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5 space-y-2">
            {editMode === "revisi" && (
              <label className="flex items-start gap-2 cursor-pointer">
                <Checkbox
                  checked={keepApproval}
                  onCheckedChange={(v) => setKeepApproval(Boolean(v))}
                  className="mt-0.5"
                />
                <span className="text-[11px] font-semibold text-foreground leading-relaxed">
                  Pertahankan approval (moderator) — status &amp; tanda tangan
                  approval tidak diulang.
                </span>
              </label>
            )}
            {isModeratorKeepEdit && (
              <p className="text-[11px] font-semibold text-primary leading-relaxed flex items-start gap-2">
                <ShieldCheck className="h-4 w-4 shrink-0 mt-0.5" />
                <span>
                  Edit moderator (akan jadi Rev. {nextRevision}). Semua data bisa
                  diubah, <strong>approval tidak diulang</strong>. Perubahan
                  tercatat di Riwayat PO &amp; Riwayat Moderator Edit, PIC +
                  approver mendapat notifikasi.
                  {editPo?.po_status === "closed" &&
                    " PO ini CLOSED (ada item yang dibatalkan)."}
                </span>
              </p>
            )}
            {overrideMode && (
              <p className="text-[11px] font-semibold text-warning leading-relaxed flex items-start gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>
                  <strong>Override moderator aktif.</strong> Tidak ada batasan:
                  sisa PR/SO, qty diterima, item dibatalkan, status PR/SO/PO,
                  harga/vendor kosong, dan gudang bisa dilewati. Pelanggaran
                  ditandai kuning di tabel item, lalu sebelum disimpan
                  ditampilkan sebagai daftar peringatan untuk dikonfirmasi.
                  Item yang sudah ada barang diterima tidak dihapus — sisa
                  qty-nya dibatalkan, supaya stok tetap konsisten.
                </span>
              </p>
            )}
          </div>
        </Content>
      )}

      {isEdit && !keepsApproval && (
        <Content>
          <div className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 flex items-start gap-2">
            <History className="h-4 w-4 text-warning shrink-0 mt-0.5" />
            <p className="text-[11px] font-semibold text-warning leading-relaxed">
              Mode revisi PO (akan jadi Rev. {nextRevision}). Semua data bisa
              diubah, termasuk menambah item dari PR, SO, atau Non-PR. Setelah
              disimpan, alur approval diulang dari awal dan perubahan tercatat
              di Riwayat PO.
              {!overrideMode &&
                " Item yang sudah ada barang diterima tidak bisa dihapus dan qty-nya tidak bisa di bawah qty diterima."}
            </p>
          </div>
        </Content>
      )}

      {/* Step Indicator */}
      <Content>
        <div className="flex items-center gap-0">
          {[
            {
              n: 1,
              label: isOutstanding ? "Pilih Barang" : "Pilih Item",
            },
            { n: 2, label: "Vendor & Harga" },
            { n: 3, label: "Informasi PO" },
          ].map((s, i) => (
            <React.Fragment key={s.n}>
              <div className="flex items-center gap-2">
                <div
                  className={cn(
                    "h-7 w-7 rounded-full flex items-center justify-center text-[11px] font-black transition-colors",
                    step > s.n
                      ? "bg-success text-success-foreground"
                      : step === s.n
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted text-muted-foreground",
                  )}
                >
                  {step > s.n ? <CheckCircle2 className="h-4 w-4" /> : s.n}
                </div>
                <span
                  className={cn(
                    "text-[10px] font-bold uppercase hidden sm:block",
                    step === s.n ? "text-foreground" : "text-muted-foreground",
                  )}
                >
                  {s.label}
                </span>
              </div>
              {i < 2 && (
                <div className="flex-1 h-0.5 mx-3 bg-border rounded-full" />
              )}
            </React.Fragment>
          ))}
        </div>
      </Content>

      {/* Step 1: Select PR */}
      {step === 1 && (
        <Content>
          <div className="space-y-4">
            {isOutstanding ? (
              <p className="text-[10px] text-primary font-semibold leading-relaxed">
                PO Outstanding (import ERP): item bisa ditambah dari master
                barang atau dihapus (selama belum ada barang diterima).
                Hubungkan item ke PR dari halaman detail PO. Item yang sudah
                terhubung ke PR tetap dibatasi sisa PR-nya.
              </p>
            ) : (
              <div className="space-y-1.5">
                <Label className="text-[10px] uppercase font-bold text-muted-foreground">
                  Sumber Item — bisa dicampur dalam satu PO
                </Label>
                <div className="flex h-10 w-full max-w-2xl overflow-hidden rounded-md border border-input">
                  {(
                    [
                      { value: "pr", label: "Dari PR" },
                      { value: "so", label: "Dari SO Reguler" },
                      { value: "non_pr", label: "Non-PR (Master Barang)" },
                    ] as { value: PoItemSource; label: string }[]
                  ).map((opt, i) => {
                    const count = sourceCount(opt.value);
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setSourceTab(opt.value)}
                        className={cn(
                          "flex flex-1 items-center justify-center gap-1.5 px-3 text-xs font-bold transition-colors",
                          i > 0 && "border-l border-input",
                          sourceTab === opt.value
                            ? "bg-primary text-primary-foreground"
                            : "bg-background text-muted-foreground hover:bg-muted",
                        )}
                      >
                        {opt.label}
                        {count > 0 && (
                          <span
                            className={cn(
                              "rounded-full px-1.5 text-[9px] font-black leading-4",
                              sourceTab === opt.value
                                ? "bg-primary-foreground text-primary"
                                : "bg-primary/15 text-primary",
                            )}
                          >
                            {count}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
                {sourceTab === "non_pr" && (
                  <p className="text-[10px] text-muted-foreground font-medium leading-relaxed">
                    Untuk barang yang PN/satuan belinya beda dengan PR (mis. PR
                    &quot;Pack of 100m Roll&quot;, dibeli &quot;1m Roll&quot;
                    x100). Item Non-PR diterima di gudang GMI-JAKARTA, lalu
                    dikonversi ke PN PR lewat Job Costing. Setelah PO dibuat,
                    item bisa dihubungkan ke PR WMS dari halaman detail PO.
                  </p>
                )}
                {sourceTab === "so" && (
                  <p className="text-[10px] text-muted-foreground font-medium leading-relaxed">
                    Untuk item SO Reguler yang stoknya belum ada. Bisa gabung
                    beberapa SO. Item SO diterima (Receive Item) di gudang
                    penerima yang dipilih, lalu dikirim ke customer lewat DO
                    Reguler dari SO masing-masing. Qty per item dibatasi sisa
                    SO-nya yang belum di-PO / dikirim.
                  </p>
                )}
                {sourceTab === "pr" && (
                  <p className="text-[10px] text-muted-foreground font-medium leading-relaxed">
                    Item ditarik dari PR WMS yang sudah approved (bisa lebih
                    dari satu PR). Qty per item dibatasi sisa PR yang belum
                    di-PO. Item PR diterima di gudang PR / gudang pilihan saat
                    Receive Item.
                  </p>
                )}
              </div>
            )}

            {!isOutstanding && sourceTab === "so" ? (
              <>
                <div className="space-y-1.5">
                  <Label className="text-[10px] uppercase font-bold text-muted-foreground">
                    SO Reguler (bisa lebih dari 1)
                  </Label>
                  <Popover open={soPopoverOpen} onOpenChange={setSoPopoverOpen}>
                    <PopoverTrigger asChild>
                      <Button
                        variant="outline"
                        className="w-full justify-start gap-2 h-10 font-bold text-xs"
                        disabled={isApproverEdit && priceLocked}
                      >
                        {loadingSoIds.length > 0 ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <ReceiptText className="h-4 w-4 text-muted-foreground" />
                        )}
                        {selectedSos.length > 0 ? (
                          <span className="text-foreground">
                            {selectedSos.length} SO dipilih{" "}
                            <span className="text-muted-foreground font-medium">
                              — klik untuk tambah / lepas SO
                            </span>
                          </span>
                        ) : (
                          <span className="text-muted-foreground">
                            Cari Nomor PO Customer / Kode SO...
                          </span>
                        )}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent
                      className="w-(--radix-popover-trigger-width) min-w-80 max-w-xl p-0"
                      align="start"
                    >
                      <Command shouldFilter={false}>
                        <CommandInput
                          placeholder="Cari nomor PO customer / kode SO..."
                          value={soSearch}
                          onValueChange={setSoSearch}
                        />
                        <CommandList>
                          {soResults.length === 0 ? (
                            <CommandEmpty>
                              {overrideMode
                                ? "Tidak ada SO yang cocok."
                                : debouncedSoSearch
                                  ? "Tidak ada SO open/partial yang cocok."
                                  : "Tidak ada SO open/partial."}
                            </CommandEmpty>
                          ) : (
                            soResults.map((so) => {
                              const isChecked = selectedSos.some(
                                (s) => s.id === so.id,
                              );
                              return (
                                <CommandItem
                                  key={so.id}
                                  value={String(so.id)}
                                  onSelect={() => handleToggleSo(so)}
                                  className={cn(
                                    "gap-3 py-3",
                                    isChecked && "bg-primary/5",
                                  )}
                                >
                                  {loadingSoIds.includes(so.id) ? (
                                    <Loader2 className="h-4 w-4 animate-spin text-muted-foreground shrink-0" />
                                  ) : isChecked ? (
                                    <CheckCircle2 className="h-4 w-4 text-primary shrink-0" />
                                  ) : (
                                    <ReceiptText className="h-4 w-4 text-muted-foreground shrink-0" />
                                  )}
                                  <div className="flex-1 min-w-0">
                                    <p className="font-bold text-xs uppercase truncate">
                                      {so.customer_po_no ? (
                                        <>PO {so.customer_po_no}</>
                                      ) : (
                                        <span className="text-muted-foreground italic normal-case font-medium">
                                          Tanpa No. PO customer
                                        </span>
                                      )}
                                    </p>
                                    <p className="text-[9px] text-muted-foreground font-medium uppercase truncate">
                                      {so.so_kode} · {so.customer?.customer_name}
                                    </p>
                                  </div>
                                  <Badge
                                    variant="outline"
                                    className="text-[9px] font-bold uppercase shrink-0"
                                  >
                                    {formatDate(so.so_tanggal)}
                                  </Badge>
                                </CommandItem>
                              );
                            })
                          )}
                        </CommandList>
                      </Command>
                    </PopoverContent>
                  </Popover>
                </div>

                {selectedSos.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center">
                    <ReceiptText className="h-6 w-6 text-muted-foreground/60 mx-auto mb-2" />
                    <p className="text-xs font-bold text-muted-foreground">
                      {loadingSoIds.length > 0
                        ? "Memuat item SO..."
                        : "Belum ada SO dipilih"}
                    </p>
                    <p className="text-[10px] text-muted-foreground font-medium mt-0.5">
                      Bisa pilih lebih dari satu SO (boleh beda customer) untuk
                      digabung dalam satu PO ke vendor.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[10px] uppercase font-bold text-muted-foreground">
                        SO Terpilih ({selectedSos.length})
                      </p>
                      <p className="text-[10px] uppercase font-bold text-muted-foreground">
                        Total {selectableItemCount} item bisa di-PO
                      </p>
                    </div>
                    <div className="rounded-lg border border-border divide-y divide-border overflow-hidden">
                      {selectedSos.map((so) => {
                        const soRows = poItems.filter((i) => i.so_id === so.id);
                        const readyCount = soRows.filter(
                          (i) => i.remaining > 0,
                        ).length;
                        const doneCount = soRows.length - readyCount;
                        const expanded = expandedSoIds.includes(so.id);
                        return (
                          <div key={so.id}>
                            <div className="flex items-center gap-3 px-3 py-2.5 bg-muted/20">
                              <button
                                type="button"
                                onClick={() => toggleSoExpanded(so.id)}
                                disabled={soRows.length === 0}
                                className="flex flex-1 min-w-0 items-center gap-2.5 text-left disabled:cursor-default"
                                title={expanded ? "Sembunyikan item" : "Lihat item SO"}
                              >
                                <ChevronRight
                                  className={cn(
                                    "h-4 w-4 shrink-0 text-muted-foreground transition-transform",
                                    expanded && "rotate-90",
                                  )}
                                />
                                <div className="min-w-0 flex-1">
                                  <span className="font-black text-xs uppercase">
                                    {so.so_kode}
                                    {so.customer_po_no
                                      ? ` · PO ${so.customer_po_no}`
                                      : ""}
                                  </span>
                                  <p className="text-[10px] text-muted-foreground font-medium uppercase truncate">
                                    {[
                                      so.customer?.customer_name,
                                      so.so_tanggal
                                        ? formatDate(so.so_tanggal)
                                        : null,
                                    ]
                                      .filter(Boolean)
                                      .join(" • ")}
                                  </p>
                                </div>
                              </button>
                              <div className="text-right shrink-0">
                                <p className="text-[11px] font-black text-foreground">
                                  {readyCount} item bisa di-PO
                                </p>
                                {doneCount > 0 && (
                                  <p className="text-[9px] font-medium text-muted-foreground">
                                    {doneCount} item sudah di-PO / dikirim
                                  </p>
                                )}
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive"
                                onClick={() => handleToggleSo(so)}
                                title={`Lepas ${so.so_kode}`}
                              >
                                <X className="h-4 w-4" />
                              </Button>
                            </div>
                            {expanded && soRows.length > 0 && (
                              <Table containerClassName="max-h-64 overflow-y-auto">
                                <TableHeader className="[&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-muted">
                                  <TableRow className="h-8 hover:bg-transparent">
                                    <TableHead className="pl-10 text-[9px] font-black uppercase text-muted-foreground w-32">
                                      Part No.
                                    </TableHead>
                                    <TableHead className="text-[9px] font-black uppercase text-muted-foreground">
                                      Nama Barang
                                    </TableHead>
                                    <TableHead className="text-[9px] font-black uppercase text-muted-foreground text-right w-20">
                                      Qty SO
                                    </TableHead>
                                    <TableHead className="text-[9px] font-black uppercase text-muted-foreground text-right w-28 pr-4">
                                      Sisa di-PO
                                    </TableHead>
                                  </TableRow>
                                </TableHeader>
                                <TableBody>
                                  {soRows.map((item) => (
                                    <TableRow
                                      key={item.so_item_id}
                                      className={cn(
                                        "border-b border-border/50",
                                        item.remaining <= 0 && "opacity-50",
                                      )}
                                    >
                                      <TableCell className="pl-10 py-2 text-[11px] font-black font-mono uppercase">
                                        {item.part_number}
                                      </TableCell>
                                      <TableCell className="py-2 text-[10px] font-medium text-muted-foreground uppercase whitespace-normal">
                                        {item.part_name}
                                      </TableCell>
                                      <TableCell className="py-2 text-right text-[11px] font-bold">
                                        {item.qty_so ?? "—"}{" "}
                                        <span className="text-[9px] font-medium text-muted-foreground">
                                          {item.satuan}
                                        </span>
                                      </TableCell>
                                      <TableCell className="py-2 pr-4 text-right">
                                        {item.remaining > 0 ? (
                                          <span className="text-[11px] font-black text-foreground">
                                            {item.remaining}
                                          </span>
                                        ) : (
                                          <Badge
                                            variant="outline"
                                            className="text-[9px] font-bold uppercase"
                                          >
                                            Sudah PO/DO
                                          </Badge>
                                        )}
                                      </TableCell>
                                    </TableRow>
                                  ))}
                                </TableBody>
                              </Table>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label className="text-[10px] uppercase font-bold text-muted-foreground flex items-center gap-1.5">
                    <Building2 className="h-3 w-3" /> Gudang Penerima
                  </Label>
                  <Select
                    value={soCabangId}
                    onValueChange={(v) => {
                      setSoCabangId(v);
                      setCabangTouched(true);
                    }}
                    disabled={isEdit && !overrideMode && Boolean(editPo?.cabang_id)}
                  >
                    <SelectTrigger className="h-10 w-full font-bold text-xs uppercase">
                      <SelectValue placeholder="Pilih gudang penerima..." />
                    </SelectTrigger>
                    <SelectContent>
                      {cabangOptions.map((c) => (
                        <SelectItem key={c.id} value={String(c.id)}>
                          {c.nama_cabang}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-[10px] text-muted-foreground font-medium">
                    {isEdit && !overrideMode && editPo?.cabang_id
                      ? "Gudang penerima PO tidak bisa diubah saat edit."
                      : overrideMode && editPo?.cabang_id
                        ? "Override moderator: gudang bisa diganti. RI item SO berikutnya dikunci ke gudang baru."
                        : "Default gudang Anda. Receive Item item SO dikunci ke gudang ini."}
                  </p>
                </div>
              </>
            ) : isOutstanding || sourceTab === "non_pr" ? (
              <>
                {!isOutstanding && (
                  <div className="space-y-1.5">
                    <Label className="text-[10px] uppercase font-bold text-muted-foreground">
                      Referensi PR (item Non-PR)
                    </Label>
                    <Input
                      value={prReferensi}
                      onChange={(e) => setPrReferensi(e.target.value)}
                      placeholder="Mis. PR-PPIC-0123 — Pack of 100m Roll (boleh PR di luar WMS)"
                      className="h-10 font-medium text-sm"
                    />
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label className="text-[10px] uppercase font-bold text-muted-foreground">
                    Tambah Barang
                  </Label>
                  <Popover
                    open={barangPopoverOpen}
                    onOpenChange={setBarangPopoverOpen}
                  >
                    <PopoverTrigger asChild>
                      <Button
                        variant="outline"
                        className="w-full justify-start gap-2 h-10 font-bold text-xs"
                      >
                        <Package className="h-4 w-4 text-muted-foreground" />
                        <span className="text-muted-foreground">
                          Cari part number / nama barang...
                        </span>
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-105 p-0" align="start">
                      <Command shouldFilter={false}>
                        <CommandInput
                          placeholder="Cari part number / nama..."
                          value={barangSearch}
                          onValueChange={setBarangSearch}
                        />
                        <CommandList>
                          {barangLoading ? (
                            <div className="py-6 flex items-center justify-center">
                              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                            </div>
                          ) : barangResults.length === 0 ? (
                            <CommandEmpty>Barang tidak ditemukan.</CommandEmpty>
                          ) : (
                            barangResults.map((b) => (
                              <CommandItem
                                key={b.id}
                                value={String(b.id)}
                                onSelect={() => handleAddBarang(b)}
                                className="gap-3 py-2.5"
                              >
                                <Package className="h-4 w-4 text-muted-foreground shrink-0" />
                                <div className="flex-1 min-w-0">
                                  <p className="font-bold text-xs font-mono uppercase">
                                    {b.part_number}
                                  </p>
                                  <p className="text-[10px] text-muted-foreground uppercase truncate">
                                    {b.part_name}
                                  </p>
                                </div>
                                <Badge
                                  variant="outline"
                                  className="text-[9px] font-bold uppercase shrink-0"
                                >
                                  {b.part_satuan}
                                </Badge>
                              </CommandItem>
                            ))
                          )}
                        </CommandList>
                      </Command>
                    </PopoverContent>
                  </Popover>
                </div>

                {poItems.some(
                  (i) => isOutstanding || poItemSource(i) === "non_pr",
                ) && (
                  <div className="rounded-lg border border-border divide-y divide-border">
                    {poItems.map((item, idx) =>
                      !isOutstanding && poItemSource(item) !== "non_pr" ? null : (
                      <div
                        key={item.po_item_id ?? `new-${item.part_id}`}
                        className="flex items-center gap-3 px-3 py-2"
                      >
                        <span className="text-[11px] font-black font-mono uppercase">
                          {item.part_number}
                        </span>
                        {isOutstanding && (
                          <Badge
                            variant="outline"
                            className={cn(
                              "text-[9px] font-bold uppercase font-mono",
                              item.pr_item_id
                                ? "border-success/40 text-success"
                                : "text-muted-foreground",
                            )}
                          >
                            {item.pr_item_id ? item.pr_kode || "PR" : "Belum PR"}
                          </Badge>
                        )}
                        <span className="flex-1 min-w-0 truncate text-[10px] text-muted-foreground uppercase">
                          {item.part_name}
                        </span>
                        <Badge
                          variant="outline"
                          className="text-[9px] font-bold uppercase"
                        >
                          {item.satuan}
                        </Badge>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 text-[10px] font-bold text-destructive"
                          onClick={() => removeItem(idx)}
                        >
                          Hapus
                        </Button>
                      </div>
                      ),
                    )}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <div className="h-4 w-1 bg-primary rounded-full" />
                  <h3 className="text-[11px] font-bold uppercase">
                    Pilih Purchase Request yang Telah Disetujui (bisa lebih dari
                    1)
                  </h3>
                </div>

                <Popover open={prPopoverOpen} onOpenChange={setPrPopoverOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      className="w-full justify-start gap-2 h-10 font-bold text-xs"
                    >
                      <Search className="h-4 w-4 text-muted-foreground" />
                      {selectedPrs.length > 0 ? (
                        <span className="text-foreground">
                          {selectedPrs.length} PR dipilih{" "}
                          <span className="text-muted-foreground font-medium">
                            — klik untuk tambah / lepas PR
                          </span>
                        </span>
                      ) : (
                        <span className="text-muted-foreground">
                          Cari Kode PR...
                        </span>
                      )}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent
                    className="w-(--radix-popover-trigger-width) min-w-80 max-w-xl p-0"
                    align="start"
                  >
                    <Command shouldFilter={false}>
                      <CommandInput
                        placeholder="Cari kode PR..."
                        value={prSearch}
                        onValueChange={setPrSearch}
                      />
                      <CommandList>
                        {loading ? (
                          <div className="py-6 flex items-center justify-center">
                            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                          </div>
                        ) : prs.length === 0 ? (
                          <CommandEmpty>
                            {overrideMode
                              ? "Tidak ada PR yang cocok."
                              : "Tidak ada PR approved yang tersedia."}
                          </CommandEmpty>
                        ) : (
                          prs.map((pr) => {
                            const isChecked = selectedPrs.some(
                              (p) => p.id === pr.id,
                            );
                            return (
                              <CommandItem
                                key={pr.id}
                                value={String(pr.id)}
                                onSelect={() => handleTogglePR(pr)}
                                className={cn(
                                  "gap-3 py-3",
                                  isChecked && "bg-primary/5",
                                )}
                              >
                                {loadingPrIds.includes(pr.id) ? (
                                  <Loader2 className="h-4 w-4 animate-spin text-muted-foreground shrink-0" />
                                ) : isChecked ? (
                                  <CheckCircle2 className="h-4 w-4 text-primary shrink-0" />
                                ) : (
                                  <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
                                )}
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <p className="font-bold text-xs uppercase">
                                      {pr.pr_kode}
                                    </p>
                                    <PrConvertStatusBadge
                                      status={pr.pr_convert_status}
                                    />
                                  </div>
                                  <p className="text-[9px] text-muted-foreground font-medium uppercase">
                                    {pr.cabang?.nama_cabang} •{" "}
                                    {pr.profiles?.nama}
                                  </p>
                                </div>
                                <Badge
                                  variant="outline"
                                  className="text-[9px] font-bold uppercase shrink-0"
                                >
                                  {formatDate(pr.pr_tanggal)}
                                </Badge>
                              </CommandItem>
                            );
                          })
                        )}
                      </CommandList>
                    </Command>
                    <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground">
                        {selectedPrs.length} PR dipilih
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        className="h-7 text-[10px] font-bold uppercase"
                        onClick={() => setPrPopoverOpen(false)}
                      >
                        Selesai
                      </Button>
                    </div>
                  </PopoverContent>
                </Popover>

                {selectedPrs.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center">
                    <FileText className="h-6 w-6 text-muted-foreground/60 mx-auto mb-2" />
                    <p className="text-xs font-bold text-muted-foreground">
                      Belum ada PR dipilih
                    </p>
                    <p className="text-[10px] text-muted-foreground font-medium mt-0.5">
                      Cari kode PR di atas. Bisa pilih lebih dari satu PR untuk
                      digabung dalam satu PO.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[10px] uppercase font-bold text-muted-foreground">
                        PR Terpilih ({selectedPrs.length})
                      </p>
                      <p className="text-[10px] uppercase font-bold text-muted-foreground">
                        Total {selectableItemCount} item siap di-PO
                      </p>
                    </div>
                    <div className="rounded-lg border border-border divide-y divide-border overflow-hidden">
                      {selectedPrs.map((pr) => {
                        const prItems = poItems.filter(
                          (i) => i.pr_id === pr.id,
                        );
                        const isPrLoading = loadingPrIds.includes(pr.id);
                        const readyCount = prItems.filter(
                          (i) => i.remaining > 0,
                        ).length;
                        const doneCount = prItems.length - readyCount;
                        const expanded =
                          expandedPrIds.includes(pr.id) && !isPrLoading;
                        return (
                          <div key={pr.id}>
                            <div className="flex items-center gap-3 px-3 py-2.5 bg-muted/20">
                              <button
                                type="button"
                                onClick={() => togglePrExpanded(pr.id)}
                                disabled={isPrLoading || prItems.length === 0}
                                className="flex flex-1 min-w-0 items-center gap-2.5 text-left disabled:cursor-default"
                                title={
                                  expanded
                                    ? "Sembunyikan item"
                                    : "Lihat item PR"
                                }
                              >
                                <ChevronRight
                                  className={cn(
                                    "h-4 w-4 shrink-0 text-muted-foreground transition-transform",
                                    expanded && "rotate-90",
                                  )}
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="font-black text-xs uppercase">
                                      {pr.pr_kode}
                                    </span>
                                    <PrConvertStatusBadge
                                      status={pr.pr_convert_status}
                                    />
                                  </div>
                                  <p className="text-[10px] text-muted-foreground font-medium uppercase truncate">
                                    {[
                                      pr.cabang?.nama_cabang,
                                      pr.profiles?.nama,
                                      pr.pr_tanggal
                                        ? formatDate(pr.pr_tanggal)
                                        : null,
                                    ]
                                      .filter(Boolean)
                                      .join(" • ")}
                                  </p>
                                </div>
                              </button>
                              <div className="text-right shrink-0">
                                {isPrLoading ? (
                                  <span className="flex items-center gap-1.5 text-[10px] font-bold text-muted-foreground">
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    Memuat item...
                                  </span>
                                ) : (
                                  <>
                                    <p className="text-[11px] font-black text-foreground">
                                      {readyCount} item siap di-PO
                                    </p>
                                    {doneCount > 0 && (
                                      <p className="text-[9px] font-medium text-muted-foreground">
                                        {doneCount} item sudah di-PO penuh
                                      </p>
                                    )}
                                  </>
                                )}
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive"
                                disabled={isPrLoading}
                                onClick={() => handleTogglePR(pr)}
                                title={`Lepas ${pr.pr_kode}`}
                              >
                                <X className="h-4 w-4" />
                              </Button>
                            </div>
                            {expanded && prItems.length > 0 && (
                              <Table containerClassName="max-h-64 overflow-y-auto">
                                <TableHeader className="[&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-muted">
                                  <TableRow className="h-8 hover:bg-transparent">
                                    <TableHead className="pl-10 text-[9px] font-black uppercase text-muted-foreground w-32">
                                      Part No.
                                    </TableHead>
                                    <TableHead className="text-[9px] font-black uppercase text-muted-foreground">
                                      Nama Barang
                                    </TableHead>
                                    <TableHead className="text-[9px] font-black uppercase text-muted-foreground text-right w-20">
                                      Qty PR
                                    </TableHead>
                                    <TableHead className="text-[9px] font-black uppercase text-muted-foreground text-right w-28 pr-4">
                                      Sisa di-PO
                                    </TableHead>
                                  </TableRow>
                                </TableHeader>
                                <TableBody>
                                  {prItems.map((item) => (
                                    <TableRow
                                      key={item.pr_item_id}
                                      className={cn(
                                        "border-b border-border/50",
                                        item.remaining <= 0 && "opacity-50",
                                      )}
                                    >
                                      <TableCell className="pl-10 py-2 text-[11px] font-black font-mono uppercase">
                                        {item.part_number}
                                      </TableCell>
                                      <TableCell className="py-2 text-[10px] font-medium text-muted-foreground uppercase whitespace-normal">
                                        {item.part_name}
                                      </TableCell>
                                      <TableCell className="py-2 text-right text-[11px] font-bold">
                                        {item.qty_pr ?? "—"}{" "}
                                        <span className="text-[9px] font-medium text-muted-foreground">
                                          {item.satuan}
                                        </span>
                                      </TableCell>
                                      <TableCell className="py-2 pr-4 text-right">
                                        {item.remaining > 0 ? (
                                          <span className="text-[11px] font-black text-foreground">
                                            {item.remaining}
                                          </span>
                                        ) : (
                                          <Badge
                                            variant="outline"
                                            className="text-[9px] font-bold uppercase"
                                          >
                                            Sudah PO
                                          </Badge>
                                        )}
                                      </TableCell>
                                    </TableRow>
                                  ))}
                                </TableBody>
                              </Table>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

              </>
            )}

            {/* Ringkasan sumber item + lanjut (semua tab) */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
              <div className="space-y-0.5">
                <p className="text-[10px] font-bold uppercase text-muted-foreground">
                  {chosenItems.length} item terpilih
                  {!isOutstanding && chosenItems.length > 0 && (
                    <>
                      {" "}
                      —{" "}
                      {(["pr", "so", "non_pr"] as PoItemSource[])
                        .filter((src) => sourceCount(src) > 0)
                        .map((src) => `${PO_ITEM_SOURCE_LABEL[src]} ${sourceCount(src)}`)
                        .join(" · ")}
                    </>
                  )}
                </p>
                {!isOutstanding && chosenItems.length > 0 && (
                  <p className="text-[10px] font-medium text-muted-foreground">
                    Jenis PO:{" "}
                    <span className="font-bold text-foreground">
                      {PO_JENIS_LABEL[derivedJenis]}
                    </span>
                    {derivedJenis === "campuran" &&
                      " — gudang Receive Item dikunci per item (SO → gudang penerima, Non-PR → GMI-JAKARTA, PR bebas)."}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-3">
                {step1Blocker && (
                  <p className="text-[10px] font-medium text-muted-foreground flex items-center gap-1.5">
                    {loadingPrIds.length > 0 || loadingSoIds.length > 0 ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <AlertCircle className="h-3.5 w-3.5" />
                    )}
                    {step1Blocker}
                  </p>
                )}
                <Button
                  className="gap-2 font-bold text-xs uppercase"
                  disabled={Boolean(step1Blocker)}
                  onClick={() => setStep(2)}
                >
                  Lanjut ke Vendor & Harga{" "}
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
            </div>
          </div>
        </Content>
      )}

      {/* Step 2: Vendor per dokumen + Harga per item */}
      {step === 2 && (
        <>
          <Content>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="h-4 w-1 bg-primary rounded-full" />
                <h3 className="text-[11px] font-bold uppercase">
                  Tentukan Vendor & Harga
                </h3>
              </div>
              <div className="flex items-center gap-1.5 text-[10px] font-bold text-muted-foreground uppercase flex-wrap justify-end">
                <FileText className="h-3.5 w-3.5" />
                {sourceSummary}
                {!isOutstanding && derivedJenis === "campuran" && (
                  <Badge
                    variant="outline"
                    className="h-4 px-1 text-[8px] font-bold uppercase border-primary/40 text-primary"
                  >
                    Campuran
                  </Badge>
                )}
              </div>
            </div>
          </Content>

          <Content>
            <div className="mb-4 flex flex-wrap items-start gap-4">
              <div className="space-y-1.5 w-full max-w-sm">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-[10px] uppercase font-bold text-muted-foreground flex items-center gap-1.5">
                    <Building2 className="h-3 w-3" />
                    {vendorMode === "single" ? "Vendor" : "Vendor Default"}
                  </Label>
                  <SegmentedToggle
                    value={vendorMode}
                    onChange={(v) => switchVendorMode(v as "single" | "item")}
                    options={[
                      { value: "single", label: "Satu Vendor" },
                      { value: "item", label: "Per Item" },
                    ]}
                  />
                </div>
                <PoVendorPicker value={selectedVendor} onSelect={handleVendorSelect} />
                <p className="text-[9px] text-muted-foreground font-medium">
                  {vendorMode === "single" ? (
                    "Vendor berlaku untuk semua item di PO ini."
                  ) : (
                    <>
                      Vendor dipilih per baris di tabel. Vendor default dipakai
                      untuk item baru / yang masih kosong.{" "}
                      {selectedVendor && (
                        <button
                          type="button"
                          onClick={applyVendorToAll}
                          className="font-bold text-primary hover:underline"
                        >
                          Terapkan ke semua item
                        </button>
                      )}
                    </>
                  )}
                </p>
              </div>
              <div
                className={cn(
                  "space-y-1.5 w-full max-w-[14rem]",
                  priceLocked && "pointer-events-none opacity-50",
                )}
                aria-disabled={priceLocked}
              >
                <Label className="text-[10px] uppercase font-bold text-muted-foreground flex items-center gap-1.5">
                  <CreditCard className="h-3 w-3" /> Mata Uang
                </Label>
                <Select
                  value={poCurrency}
                  onValueChange={(val) =>
                    handleCurrencyChange(val as PoCurrency)
                  }
                >
                  <SelectTrigger className="h-10 font-bold text-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PO_CURRENCY_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[9px] text-muted-foreground font-medium">
                  Berlaku untuk harga, pajak, diskon & ongkir PO ini.
                </p>
              </div>
              <div
                className={cn(
                  "space-y-1.5 w-full max-w-xs",
                  priceLocked && "pointer-events-none opacity-50",
                )}
                aria-disabled={priceLocked}
              >
                <Label className="text-[10px] uppercase font-bold text-muted-foreground flex items-center gap-1.5">
                  <Percent className="h-3 w-3" /> Pajak (PPN / PPh)
                </Label>
                <div className="flex h-10 items-center gap-2">
                  <SegmentedToggle
                    size="md"
                    value={taxMode}
                    onChange={(v) => switchTaxMode(v as PoTaxMode)}
                    options={[
                      { value: "document", label: "Per Dokumen" },
                      { value: "item", label: "Per Item" },
                    ]}
                  />
                  {taxMode === "item" && (
                    <PoItemTaxPicker
                      value={normalizeItemTax(null)}
                      onChange={applyTaxToSelected}
                      trigger={
                        <Button
                          type="button"
                          variant="outline"
                          className="h-10 gap-1 px-2.5 text-[10px] font-bold uppercase"
                        >
                          Atur Semua
                        </Button>
                      }
                    />
                  )}
                </div>
                <p className="text-[9px] text-muted-foreground font-medium">
                  {taxMode === "item"
                    ? "Tarif pajak diatur di kolom Pajak tiap item."
                    : "Tarif PPN & PPh diisi sekali untuk seluruh PO di langkah berikutnya."}
                </p>
              </div>
            </div>
            <Table containerClassName="max-h-[55vh] overflow-y-auto">
              <TableHeader className="bg-muted/50 [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-muted [&_th]:shadow-[0_2px_4px_-2px_rgba(0,0,0,0.15)]">
                <TableRow className="h-10 hover:bg-transparent">
                  <TableHead className="w-10 pl-4">
                    <Checkbox
                      checked={allItemsSelected}
                      disabled={selectableItemCount === 0}
                      onCheckedChange={(v) => toggleAllItems(Boolean(v))}
                    />
                  </TableHead>
                  <TableHead className="text-[9px] font-black uppercase text-muted-foreground w-24">
                    Sumber
                  </TableHead>
                  <TableHead className="text-[9px] font-black uppercase text-muted-foreground w-28">
                    Part No.
                  </TableHead>
                  <TableHead className="text-[9px] font-black uppercase text-muted-foreground">
                    Nama Barang
                  </TableHead>
                  <TableHead className="text-[9px] font-black uppercase text-muted-foreground text-center w-24">
                    Qty (Sisa)
                  </TableHead>
                  <TableHead className="text-[9px] font-black uppercase text-muted-foreground w-36">
                    Harga Satuan
                  </TableHead>
                  {vendorMode === "item" && (
                    <TableHead className="text-[9px] font-black uppercase text-muted-foreground w-44">
                      Vendor
                    </TableHead>
                  )}
                  {taxMode === "item" && (
                    <TableHead className="text-[9px] font-black uppercase text-muted-foreground w-40 pr-4">
                      Pajak
                    </TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {poItems.map((item, idx) => {
                  // Item yang dibatalkan terkunci (nilai dipertahankan server).
                  // Override moderator: tetap bisa diubah (peringatan).
                  const locked = !overrideMode && (item.qty_cancelled || 0) > 0;
                  const warns = rowWarnings(item);
                  return (
                    <TableRow
                      key={idx}
                      className={cn(
                        "border-b border-border/50 hover:bg-muted/20",
                        (!item.selected || locked) && "opacity-50",
                        warns.length > 0 && "bg-warning/5",
                      )}
                    >
                      <TableCell className="pl-4 py-3 align-top">
                        <Checkbox
                          checked={item.selected}
                          disabled={!overrideMode && (item.remaining <= 0 || locked)}
                          onCheckedChange={(v) =>
                            toggleItemSelected(idx, Boolean(v))
                          }
                        />
                      </TableCell>
                      <TableCell className="py-3 align-top">
                        <Badge
                          variant="outline"
                          className="text-[9px] font-bold uppercase"
                        >
                          {item.so_item_id
                            ? item.so_kode || "SO"
                            : item.pr_kode || (isOutstanding ? "Belum PR" : "Non-PR")}
                        </Badge>
                      </TableCell>
                      <TableCell className="py-3 align-top">
                        <span className="text-[11px] font-black text-foreground font-mono uppercase tracking-wide">
                          {item.part_number}
                        </span>
                      </TableCell>
                      <TableCell className="py-3 align-top max-w-45">
                        <span className="text-[10px] font-medium text-muted-foreground uppercase leading-snug wrap-break-word whitespace-normal">
                          {item.part_name}
                        </span>
                      </TableCell>
                      <TableCell className="text-center py-3 align-middle">
                        <div className="flex flex-col items-center gap-0.5">
                          <Input
                            type="number"
                            min={overrideMode ? 0 : item.qty_received || 0}
                            max={
                              !overrideMode && Number.isFinite(item.remaining)
                                ? item.remaining
                                : undefined
                            }
                            disabled={!item.selected || locked}
                            value={item.qty}
                            onChange={(e) =>
                              updateItemQty(idx, Number(e.target.value) || 0)
                            }
                            className="h-8 w-20 text-center font-bold text-sm mx-auto"
                          />
                          <span className="text-[9px] font-medium text-muted-foreground">
                            {Number.isFinite(item.remaining)
                              ? `Sisa ${item.remaining} ${item.satuan}`
                              : item.satuan}
                          </span>
                          {(item.qty_received || 0) > 0 && (
                            <span className="text-[9px] font-bold text-success">
                              Diterima {item.qty_received}
                            </span>
                          )}
                          {(item.qty_cancelled || 0) > 0 && (
                            <span className="text-[9px] font-bold text-destructive">
                              Dibatalkan {item.qty_cancelled}
                              {locked ? " · terkunci" : ""}
                            </span>
                          )}
                          {warns.map((w) => (
                            <span
                              key={w}
                              className="text-[9px] font-bold text-warning"
                            >
                              ⚠ {w}
                            </span>
                          ))}
                        </div>
                      </TableCell>
                      <TableCell className="py-2 pr-4 align-middle">
                        {canViewPrice && !locked ? (
                          <PoMoneyInput
                            currency={poCurrency}
                            value={item.harga}
                            onChange={(v) => updateItemField(idx, "harga", v)}
                            className="h-8"
                            inputClassName="text-xs"
                          />
                        ) : (
                          <div className="flex items-center h-8 rounded-md border border-input bg-muted/40 px-2 text-xs font-bold text-muted-foreground uppercase">
                            {canViewPrice ? formatCurrency(item.harga) : "Restricted"}
                          </div>
                        )}
                      </TableCell>
                      {vendorMode === "item" && (
                        <TableCell className="py-2 align-middle">
                          <PoVendorPicker
                            compact
                            placeholder="Pilih vendor"
                            value={
                              item.vendor ??
                              (item.vendor_id && item.vendor_id === selectedVendor?.id
                                ? selectedVendor
                                : null)
                            }
                            onSelect={(v) => updateItemVendor(idx, v)}
                            className={cn(
                              item.selected && !item.vendor_id && "border-destructive/60",
                              locked && "pointer-events-none",
                            )}
                          />
                        </TableCell>
                      )}
                      {taxMode === "item" && (
                        <TableCell className="py-2 pr-4 align-middle">
                          <PoItemTaxPicker
                            value={itemTaxOf(item)}
                            onChange={(t) => updateItemTax(idx, t)}
                            disabled={!item.selected || priceLocked || locked}
                          />
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>

            <div className="flex items-center justify-between p-4 border-t border-border bg-muted/30 mt-2">
              <span className="text-[10px] font-bold uppercase text-muted-foreground">
                Subtotal Item (Qty × Harga)
              </span>
              <span className="text-sm font-black text-foreground">
                {maskedPriceText(canViewPrice, formatCurrency(totalNilai))}
              </span>
            </div>
            <p className="px-4 pb-2 text-[9px] text-muted-foreground font-medium">
              Pajak, diskon, dan ongkos kirim diisi di langkah berikutnya.
            </p>

            <div className="flex justify-between pt-2">
              <Button
                variant="ghost"
                className="gap-2 font-bold text-xs"
                onClick={() => setStep(1)}
              >
                <ArrowLeft className="h-4 w-4" /> Kembali
              </Button>
              <Button
                className="gap-2 font-bold text-xs uppercase"
                onClick={() => setStep(3)}
              >
                Lanjut ke Informasi PO <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </Content>
        </>
      )}

      {/* Step 3: PO Header */}
      {step === 3 && (
        <Content>
          <div className="space-y-6">
            <div className="flex items-center gap-2">
              <div className="h-4 w-1 bg-primary rounded-full" />
              <h3 className="text-[11px] font-bold uppercase">
                Informasi Purchase Order
              </h3>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div className="space-y-2">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Kode PO <span className="text-destructive">*</span>
                </Label>
                <div className="flex items-center gap-2">
                  <ShoppingCart className="w-4 h-4 text-muted-foreground" />
                  <Input
                    value={poKode}
                    onChange={(e) => setPoKode(e.target.value)}
                    placeholder="PO-XXX-0001"
                    className="h-10 font-bold text-sm"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  PIC / Pembuat
                </Label>
                <div className="flex items-center gap-2">
                  <User className="w-4 h-4 text-muted-foreground" />
                  <div className="flex h-10 w-full items-center rounded-md border border-border bg-muted/40 px-3 py-2 text-sm font-semibold text-foreground">
                    {(isEdit ? editPo?.po_pic : userProfile?.nama) || "-"}
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Tanggal PO <span className="text-destructive">*</span>
                </Label>
                <div className="flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-muted-foreground" />
                  <DatePickerString
                    value={poTanggal}
                    onChange={setPoTanggal}
                    className="h-10 font-bold text-sm"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Estimasi Tanggal Penerimaan
                </Label>
                <div className="flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-muted-foreground" />
                  <DatePickerString
                    value={poEstimasi}
                    onChange={setPoEstimasi}
                    className="h-10 font-bold text-sm"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Syarat Pembayaran (Payment Term)
                </Label>
                <div className="flex items-center gap-2">
                  <CreditCard className="w-4 h-4 text-muted-foreground shrink-0" />
                  <Select
                    value={
                      paymentTermCustom ? "__custom__" : poPaymentTerm || ""
                    }
                    onValueChange={(val) => {
                      if (val === "__custom__") {
                        setPaymentTermCustom(true);
                        setPoPaymentTerm("");
                      } else {
                        setPaymentTermCustom(false);
                        setPoPaymentTerm(val);
                      }
                    }}
                  >
                    <SelectTrigger className="h-10 font-bold text-sm flex-1">
                      <SelectValue placeholder="Pilih syarat pembayaran..." />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="Cash / COD">Cash / COD</SelectItem>
                      <SelectItem value="NET 7">NET 7</SelectItem>
                      <SelectItem value="NET 14">NET 14</SelectItem>
                      <SelectItem value="NET 30">NET 30</SelectItem>
                      <SelectItem value="NET 45">NET 45</SelectItem>
                      <SelectItem value="NET 60">NET 60</SelectItem>
                      <SelectItem value="DP 30%">DP 30%</SelectItem>
                      <SelectItem value="DP 50%">DP 50%</SelectItem>
                      <SelectItem value="Kredit">Kredit</SelectItem>
                      <SelectItem value="__custom__">
                        Lainnya / Custom...
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {paymentTermCustom && (
                  <Input
                    value={poPaymentTerm}
                    onChange={(e) => setPoPaymentTerm(e.target.value)}
                    placeholder="Masukkan syarat pembayaran lainnya..."
                    className="h-10 font-bold text-sm"
                    autoFocus
                  />
                )}
              </div>

              <div className="space-y-2">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Lokasi / Cabang
                </Label>
                <div className="flex items-center gap-2">
                  <Building2 className="w-4 h-4 text-muted-foreground" />
                  {overrideMode ? (
                    <Select
                      value={soCabangId}
                      onValueChange={(v) => {
                        setSoCabangId(v);
                        setCabangTouched(true);
                      }}
                    >
                      <SelectTrigger className="h-10 w-full font-bold text-sm">
                        <SelectValue placeholder="Pilih lokasi / gudang PO..." />
                      </SelectTrigger>
                      <SelectContent>
                        {cabangOptions.map((c) => (
                          <SelectItem key={c.id} value={String(c.id)}>
                            {c.nama_cabang}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                  <div className="flex h-10 w-full items-center rounded-md border border-border bg-muted/40 px-3 py-2 text-sm font-semibold text-foreground">
                    {(isEdit
                      ? editPo?.cabang?.nama_cabang ||
                        cabangOptions.find((c) => String(c.id) === soCabangId)
                          ?.nama_cabang
                      : hasSoItems
                        ? cabangOptions.find(
                            (c) => String(c.id) === soCabangId,
                          )?.nama_cabang
                        : hasPrItems
                          ? `Mengikuti PR${selectedPrs[0]?.cabang?.nama_cabang ? ` (${selectedPrs[0].cabang.nama_cabang})` : ""}`
                          : userProfile?.cabang?.nama_cabang) || "-"}
                  </div>
                  )}
                </div>
              </div>

              <div className="md:col-span-2 space-y-2">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Keterangan
                </Label>
                <Textarea
                  value={poKeterangan}
                  onChange={(e) => setPoKeterangan(e.target.value)}
                  placeholder="Keterangan tambahan, instruksi khusus, dll..."
                  className="resize-none min-h-20 font-medium text-sm"
                />
              </div>

              {/* Pajak, Diskon & Ongkir (dikunci untuk approver tanpa akses harga) */}
              {priceLocked ? (
                <div className="md:col-span-2 rounded-xl border border-border bg-muted/20 p-4 text-[11px] font-semibold text-muted-foreground">
                  Pajak, diskon, ongkos kirim & mata uang dikunci — hanya
                  purchasing yang dapat mengubahnya. Nilai lama dipertahankan.
                </div>
              ) : (
              <div className="md:col-span-2 space-y-4 rounded-xl border border-border bg-muted/20 p-4">
                <div className="flex items-center gap-2">
                  <Percent className="w-4 h-4 text-muted-foreground" />
                  <h4 className="text-[11px] font-bold uppercase text-foreground">
                    Pajak, Diskon & Ongkos Kirim
                  </h4>
                </div>

                <div className="flex items-center gap-2">
                  <Checkbox
                    id="harga-termasuk-pajak"
                    checked={hargaTermasukPajak}
                    onCheckedChange={(v) => setHargaTermasukPajak(Boolean(v))}
                  />
                  <Label
                    htmlFor="harga-termasuk-pajak"
                    className="text-xs font-semibold cursor-pointer"
                  >
                    Harga sudah termasuk pajak (PPN tidak ditambahkan lagi ke
                    total)
                  </Label>
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  {taxMode === "document" && (
                  <div className="space-y-2">
                    <Label className="text-[10px] font-bold uppercase text-muted-foreground">
                      PPN
                    </Label>
                    <div className="flex items-center gap-2">
                      <div className="flex h-10 shrink-0 overflow-hidden rounded-md border border-input">
                        <button
                          type="button"
                          onClick={() => setPpnMode("percent")}
                          className={cn(
                            "px-2.5 text-xs font-bold transition-colors",
                            ppnMode === "percent"
                              ? "bg-primary text-primary-foreground"
                              : "bg-background text-muted-foreground hover:bg-muted",
                          )}
                        >
                          %
                        </button>
                        <button
                          type="button"
                          onClick={() => setPpnMode("amount")}
                          className={cn(
                            "px-2.5 text-xs font-bold border-l border-input transition-colors",
                            ppnMode === "amount"
                              ? "bg-primary text-primary-foreground"
                              : "bg-background text-muted-foreground hover:bg-muted",
                          )}
                        >
                          {currencySymbol}
                        </button>
                      </div>
                      {ppnMode === "percent" ? (
                        <Select
                          value={String(ppnRate)}
                          onValueChange={(val) => setPpnRate(Number(val))}
                        >
                          <SelectTrigger className="h-10 font-bold text-sm">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {PPN_RATE_OPTIONS.map((opt) => (
                              <SelectItem
                                key={opt.value}
                                value={String(opt.value)}
                              >
                                {opt.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <PoMoneyInput
                          currency={poCurrency}
                          value={ppnAmountManual}
                          onChange={setPpnAmountManual}
                          className="h-10 flex-1"
                          inputClassName="text-sm"
                        />
                      )}
                    </div>
                  </div>
                  )}
                  <div className="space-y-2">
                    <Label className="text-[10px] font-bold uppercase text-muted-foreground">
                      Diskon
                    </Label>
                    <div className="flex items-center gap-2">
                      <div className="flex h-10 shrink-0 overflow-hidden rounded-md border border-input">
                        <button
                          type="button"
                          onClick={() => setDiskonMode("percent")}
                          className={cn(
                            "px-2.5 text-xs font-bold transition-colors",
                            diskonMode === "percent"
                              ? "bg-primary text-primary-foreground"
                              : "bg-background text-muted-foreground hover:bg-muted",
                          )}
                        >
                          %
                        </button>
                        <button
                          type="button"
                          onClick={() => setDiskonMode("amount")}
                          className={cn(
                            "px-2.5 text-xs font-bold border-l border-input transition-colors",
                            diskonMode === "amount"
                              ? "bg-primary text-primary-foreground"
                              : "bg-background text-muted-foreground hover:bg-muted",
                          )}
                        >
                          {currencySymbol}
                        </button>
                      </div>
                      <Input
                        type="number"
                        min={0}
                        value={diskonValue || ""}
                        onChange={(e) =>
                          setDiskonValue(
                            Math.max(0, Number(e.target.value) || 0),
                          )
                        }
                        placeholder="0"
                        className="h-10 font-bold text-sm"
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label className="text-[10px] font-bold uppercase text-muted-foreground">
                      Ongkos Kirim
                    </Label>
                    <PoMoneyInput
                      currency={poCurrency}
                      value={ongkir}
                      onChange={setOngkir}
                      className="h-10"
                      inputClassName="text-sm"
                    />
                  </div>
                </div>

                {taxMode === "item" ? (
                  <div className="rounded-lg border border-primary/30 bg-primary/5 p-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[10px] font-bold uppercase text-primary">
                        PPN & PPh dihitung per item
                      </p>
                      <button
                        type="button"
                        onClick={() => setStep(2)}
                        className="text-[10px] font-bold text-primary hover:underline"
                      >
                        Ubah di langkah 2
                      </button>
                    </div>
                    {poTax.ppnBreakdown.length === 0 && poTax.pphBreakdown.length === 0 ? (
                      <p className="text-[10px] text-muted-foreground">
                        Belum ada item yang dikenai pajak.
                      </p>
                    ) : (
                      [...poTax.ppnBreakdown, ...poTax.pphBreakdown].map((l) => (
                        <div
                          key={l.label}
                          className="flex items-center justify-between text-[10px] font-semibold text-muted-foreground"
                        >
                          <span>
                            {l.label} × DPP{" "}
                            {maskedPriceText(canViewPrice, formatCurrency(l.dpp))}
                          </span>
                          <span className="text-foreground font-bold">
                            {maskedPriceText(canViewPrice, formatCurrency(l.amount))}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                ) : (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label className="text-[10px] font-bold uppercase text-muted-foreground">
                      PPh (Potong-Pungut)
                    </Label>
                    <Select
                      value={pphType || "none"}
                      onValueChange={(val) => {
                        if (val === "none") {
                          setPphType("");
                          setPphRate(0);
                        } else {
                          setPphType(val);
                          setPphRate(getPphDefaultRate(val));
                        }
                      }}
                    >
                      <SelectTrigger className="h-10 font-bold text-sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">Tanpa PPh</SelectItem>
                        {PPH_TYPE_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {pphType && (
                    <div className="space-y-2">
                      <Label className="text-[10px] font-bold uppercase text-muted-foreground">
                        Nilai PPh
                      </Label>
                      <div className="flex items-center gap-2">
                        <div className="flex h-10 shrink-0 overflow-hidden rounded-md border border-input">
                          <button
                            type="button"
                            onClick={() => setPphMode("percent")}
                            className={cn(
                              "px-2.5 text-xs font-bold transition-colors",
                              pphMode === "percent"
                                ? "bg-primary text-primary-foreground"
                                : "bg-background text-muted-foreground hover:bg-muted",
                            )}
                          >
                            %
                          </button>
                          <button
                            type="button"
                            onClick={() => setPphMode("amount")}
                            className={cn(
                              "px-2.5 text-xs font-bold border-l border-input transition-colors",
                              pphMode === "amount"
                                ? "bg-primary text-primary-foreground"
                                : "bg-background text-muted-foreground hover:bg-muted",
                            )}
                          >
                            {currencySymbol}
                          </button>
                        </div>
                        {pphMode === "percent" ? (
                          <Input
                            type="number"
                            min={0}
                            step={0.1}
                            value={pphRate}
                            onChange={(e) =>
                              setPphRate(
                                Math.max(0, Number(e.target.value) || 0),
                              )
                            }
                            className="h-10 font-bold text-sm"
                          />
                        ) : (
                          <PoMoneyInput
                            currency={poCurrency}
                            value={pphAmountManual}
                            onChange={setPphAmountManual}
                            className="h-10 flex-1"
                            inputClassName="text-sm"
                          />
                        )}
                      </div>
                    </div>
                  )}
                </div>
                )}

                <p className="text-[9px] text-muted-foreground font-medium">
                  PPh adalah pajak potong-pungut — dipotong dari pembayaran ke
                  vendor, tidak mengurangi Total PO di ringkasan bawah.
                </p>
              </div>
              )}

              {isEdit && (
                <div className="md:col-span-2 space-y-2">
                  <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                    Alasan Revisi <span className="text-destructive">*</span>
                  </Label>
                  <Textarea
                    value={revisionReason}
                    onChange={(e) => setRevisionReason(e.target.value)}
                    placeholder="Mis. vendor revisi harga, tambah item dari PR baru, koreksi qty..."
                    className="resize-none min-h-20 font-medium text-sm"
                  />
                  <p className="text-[9px] text-muted-foreground font-medium">
                    Dicatat di Riwayat PO dan dikirim ke PIC PO.
                  </p>
                </div>
              )}

              {/* Approval Template (edit approver/moderator: approval tetap, tidak dipilih ulang) */}
              {!keepsApproval && (
              <div className="md:col-span-2 space-y-2">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Alur Approval <span className="text-destructive">*</span>
                </Label>
                <div className="flex items-start gap-2">
                  <ShieldCheck className="w-4 h-4 text-muted-foreground mt-2.5 shrink-0" />
                  <div className="flex-1 space-y-3">
                    <Popover
                      open={templatePopoverOpen}
                      onOpenChange={setTemplatePopoverOpen}
                    >
                      <PopoverTrigger asChild>
                        <Button
                          variant="outline"
                          className="w-full justify-start gap-2 h-10 font-bold text-xs"
                        >
                          <Search className="h-3.5 w-3.5 text-muted-foreground" />
                          <span
                            className={cn(
                              selectedTemplateId
                                ? "text-foreground"
                                : "text-muted-foreground",
                            )}
                          >
                            {selectedTemplateId
                              ? (templates.find(
                                  (t) => t.id.toString() === selectedTemplateId,
                                )?.name ?? "Pilih template...")
                              : "Pilih template approval..."}
                          </span>
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent className="w-80 p-0" align="start">
                        <Command>
                          <CommandInput
                            placeholder="Cari template..."
                            value={templateSearch}
                            onValueChange={setTemplateSearch}
                          />
                          <CommandList>
                            {templates.length === 0 ? (
                              <CommandEmpty>
                                Tidak ada template untuk PO.
                              </CommandEmpty>
                            ) : (
                              templates
                                .filter((t) =>
                                  t.name
                                    .toLowerCase()
                                    .includes(templateSearch.toLowerCase()),
                                )
                                .map((t) => (
                                  <CommandItem
                                    key={t.id}
                                    value={t.name}
                                    onSelect={() => {
                                      setSelectedTemplateId(t.id.toString());
                                      setTemplatePopoverOpen(false);
                                    }}
                                    className="text-xs font-bold gap-2"
                                  >
                                    <CheckCircle2
                                      className={cn(
                                        "h-3.5 w-3.5",
                                        selectedTemplateId === t.id.toString()
                                          ? "text-primary"
                                          : "text-transparent",
                                      )}
                                    />
                                    {t.name}
                                  </CommandItem>
                                ))
                            )}
                          </CommandList>
                        </Command>
                      </PopoverContent>
                    </Popover>

                    {/* Step preview */}
                    {selectedTemplateId &&
                      (() => {
                        const tpl = templates.find(
                          (t) => t.id.toString() === selectedTemplateId,
                        );
                        if (!tpl) return null;
                        const sorted = [...(tpl.steps || [])].sort(
                          (a: any, b: any) => a.step_order - b.step_order,
                        );
                        return (
                          <div className="flex flex-col gap-1">
                            {sorted.map((step: any, i: number) => {
                              const isRequester =
                                step.approver_type === "requester";
                              const displayName = isRequester
                                ? userProfile?.nama || "Anda"
                                : step.profiles?.nama || "—";
                              return (
                                <div
                                  key={i}
                                  className="flex items-center gap-2"
                                >
                                  <div
                                    className={cn(
                                      "h-5 w-5 rounded-full flex items-center justify-center text-[9px] font-black shrink-0",
                                      i === 0
                                        ? "bg-success text-success-foreground"
                                        : "bg-primary/10 text-primary",
                                    )}
                                  >
                                    {i + 1}
                                  </div>
                                  <span className="text-[10px] font-bold text-foreground">
                                    {displayName}
                                  </span>
                                  {isRequester && (
                                    <Badge
                                      variant="outline"
                                      className="text-[8px] font-bold uppercase px-1 py-0"
                                    >
                                      Requester
                                    </Badge>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        );
                      })()}
                  </div>
                </div>
              </div>
              )}
            </div>

            {/* Summary */}
            <div className="p-4 bg-muted/40 border border-border rounded-xl space-y-2">
              <div className="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground">
                <span>Sumber Item</span>
                <span className="text-foreground font-mono text-right">
                  {sourceSummary}
                </span>
              </div>
              {!isOutstanding && (
                <div className="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground">
                  <span>Jenis PO</span>
                  <span className="text-foreground">
                    {PO_JENIS_LABEL[derivedJenis]}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground">
                <span>Jumlah Item</span>
                <span className="text-foreground">
                  {poItems.filter((i) => i.selected).length} item
                </span>
              </div>
              <div className="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground">
                <span>Vendor</span>
                <span className="text-foreground text-right">
                  {vendorMode === "item"
                    ? (() => {
                        const names = Array.from(
                          new Set(
                            poItems
                              .filter((i) => i.selected)
                              .map(
                                (i) =>
                                  i.vendor?.vendor_name ??
                                  (i.vendor_id === selectedVendor?.id
                                    ? selectedVendor?.vendor_name
                                    : null),
                              )
                              .filter(Boolean),
                          ),
                        );
                        return names.length > 1
                          ? `${names.length} vendor`
                          : names[0] || "-";
                      })()
                    : selectedVendor?.vendor_name || "-"}
                </span>
              </div>
              <div className="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground">
                <span>Mata Uang</span>
                <span className="text-foreground">{poCurrency}</span>
              </div>

              <div className="space-y-1.5 border-t border-border pt-2">
                <div className="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground">
                  <span>Subtotal</span>
                  <span className="text-foreground">
                    {maskedPriceText(
                      canViewPrice,
                      formatCurrency(poTax.subtotal),
                    )}
                  </span>
                </div>
                {poTax.diskonAmount > 0 && (
                  <div className="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground">
                    <span>
                      Diskon
                      {diskonMode === "percent" ? ` (${diskonValue}%)` : ""}
                    </span>
                    <span className="text-destructive">
                      -{" "}
                      {maskedPriceText(
                        canViewPrice,
                        formatCurrency(poTax.diskonAmount),
                      )}
                    </span>
                  </div>
                )}
                {summaryPpnLines.map((l) => (
                  <div
                    key={l.label}
                    className="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground"
                  >
                    <span>
                      {l.label}
                      {hargaTermasukPajak ? " — sudah termasuk harga" : ""}
                    </span>
                    <span className="text-foreground">
                      {hargaTermasukPajak
                        ? "-"
                        : `+ ${maskedPriceText(canViewPrice, formatCurrency(l.amount))}`}
                    </span>
                  </div>
                ))}
                {ongkir > 0 && (
                  <div className="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground">
                    <span>Ongkos Kirim</span>
                    <span className="text-foreground">
                      + {maskedPriceText(canViewPrice, formatCurrency(ongkir))}
                    </span>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between text-sm font-black uppercase pt-2 border-t border-border">
                <span>Total PO</span>
                <span className="text-primary">
                  {maskedPriceText(canViewPrice, formatCurrency(poTax.totalPo))}
                </span>
              </div>

              {summaryPphLines.length > 0 && (
                <>
                  {summaryPphLines.map((l) => (
                    <div
                      key={l.label}
                      className="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground pt-1"
                    >
                      <span>{l.label}</span>
                      <span className="text-destructive">
                        - {maskedPriceText(canViewPrice, formatCurrency(l.amount))}
                      </span>
                    </div>
                  ))}
                  <div className="flex items-center justify-between text-xs font-black uppercase pt-1.5 border-t border-dashed border-border">
                    <span>Dibayar ke Vendor</span>
                    <span className="text-foreground">
                      {maskedPriceText(
                        canViewPrice,
                        formatCurrency(poTax.dibayarKeVendor),
                      )}
                    </span>
                  </div>
                </>
              )}
            </div>

            <div className="flex justify-between pt-2">
              <Button
                variant="ghost"
                className="gap-2 font-bold text-xs"
                onClick={() => setStep(2)}
                disabled={submitting}
              >
                <ArrowLeft className="h-4 w-4" /> Kembali
              </Button>
              <Button
                className="gap-2 font-bold text-xs uppercase px-6"
                onClick={handleSubmit}
                disabled={
                  submitting ||
                  !poKode.trim() ||
                  (!keepsApproval && !selectedTemplateId) ||
                  (isEdit && !revisionReason.trim())
                }
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Menyimpan...
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="h-4 w-4" />
                    {keepsApproval
                      ? `Simpan Edit (Rev. ${nextRevision})`
                      : isEdit
                        ? `Simpan Revisi (Rev. ${nextRevision})`
                        : "Buat Purchase Order"}
                  </>
                )}
              </Button>
            </div>
          </div>
        </Content>
      )}

      <MRSignatureDialog
        open={isSignatureOpen}
        onOpenChange={setIsSignatureOpen}
        onConfirm={handleConfirmSignature}
      />
    </>
  );
}

// Toggle 2 pilihan bergaya tombol nempel (dipakai mode vendor & mode pajak).
function SegmentedToggle({
  value,
  onChange,
  options,
  size = "sm",
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  size?: "sm" | "md";
}) {
  return (
    <div
      className={cn(
        "flex shrink-0 overflow-hidden rounded-md border border-input",
        size === "md" ? "h-10" : "h-6",
      )}
    >
      {options.map((opt, i) => (
        <button
          key={opt.value}
          type="button"
          onClick={() => onChange(opt.value)}
          className={cn(
            "font-bold uppercase transition-colors",
            size === "md" ? "px-3 text-[10px]" : "px-2 text-[9px]",
            i > 0 && "border-l border-input",
            value === opt.value
              ? "bg-primary text-primary-foreground"
              : "bg-background text-muted-foreground hover:bg-muted",
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
