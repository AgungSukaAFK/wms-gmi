"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ChevronsUpDown, Plus, Trash2 } from "lucide-react";
import { toast } from "@/lib/toast";
import { Content } from "@/components/content";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { DatePicker } from "@/components/date-picker";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { createClient } from "@/lib/supabase/client";
import {
  createSpb,
  getApprovalTemplateSteps,
  getStockOutApprovalTemplates,
} from "@/services/spb-actions";
import { useRouter } from "next/navigation";
import { toYmdLocal } from "@/lib/utils";
import { VendorPicker, type VendorOption } from "@/components/vendor-consignment/vendor-picker";
import { UnitPicker, type UnitOption } from "@/components/units/unit-picker";
import { orIlikePattern, orIlikePrefixPattern } from "@/lib/supabase/search-filter";
import { getSessionUser } from "@/lib/supabase/session-user";

type Barang = {
  id: number;
  part_number: string;
  part_name: string;
  part_satuan: string;
};

type StockRow = {
  part_id: number;
  qty: number;
};

type SpbItem = {
  part_id: number;
  dtl_spb_part_number: string;
  dtl_spb_part_name: string;
  dtl_spb_part_satuan: string;
  dtl_spb_qty: number;
  // Sumber barang per item: Stok GMI atau stok titipan vendor (konsinyasi).
  dtl_spb_is_consignment: boolean;
  dtl_spb_vendor_id: number | null;
  vendor_name: string | null;
};

const itemKey = (i: { part_id: number; dtl_spb_is_consignment: boolean; dtl_spb_vendor_id: number | null }) =>
  `${i.dtl_spb_is_consignment ? i.dtl_spb_vendor_id : 0}:${i.part_id}`;

type ApprovalTemplateOption = {
  id: number;
  name: string;
  cabang_id: number | null;
};

type ApprovalTemplateStep = {
  id: number;
  step_order: number;
  approver_type: string;
  level: string;
  position_label: string | null;
  profiles: {
    nama: string;
    email: string;
    cabang: { nama_cabang: string } | null;
  } | null;
};

export default function SpbCreatePage() {
  const router = useRouter();
  const supabase = createClient();

  const [loading, setLoading] = useState(false);
  const [masterLoading, setMasterLoading] = useState(true);

  const [spbNo, setSpbNo] = useState("");
  const [spbTanggal, setSpbTanggal] = useState<Date | undefined>(new Date());

  const [section, setSection] = useState("");
  const [noWo, setNoWo] = useState("");
  const [picGmi, setPicGmi] = useState("");
  const [picPpa, setPicPpa] = useState("");
  // Kode/Tipe/Brand unit diambil dari Data Master Unit, tidak diketik manual.
  const [unit, setUnit] = useState<UnitOption | null>(null);
  const [hm, setHm] = useState("");
  const [remark, setRemark] = useState("");
  const [gudang, setGudang] = useState("");
  const [cabangId, setCabangId] = useState<number | null>(null);
  const [approvalTemplateId, setApprovalTemplateId] = useState<string>("");
  const [approvalTemplates, setApprovalTemplates] = useState<
    ApprovalTemplateOption[]
  >([]);
  const [templateSteps, setTemplateSteps] = useState<ApprovalTemplateStep[]>(
    [],
  );
  const [templateStepsLoading, setTemplateStepsLoading] = useState(false);

  const [partPickerOpen, setPartPickerOpen] = useState(false);
  const [partSearch, setPartSearch] = useState("");
  const [partOptions, setPartOptions] = useState<Barang[]>([]);
  const [partLoading, setPartLoading] = useState(false);
  const partTriggerRef = useRef<HTMLDivElement | null>(null);
  const [partPopoverWidth, setPartPopoverWidth] = useState<number>(0);

  const [selectedPartId, setSelectedPartId] = useState<string>("");

  // Sumber barang dipilih PER ITEM: Stok GMI atau Konsinyasi (stok titipan
  // vendor di gudang ini). 1 SPB boleh campur keduanya.
  const [isKonsinyasi, setIsKonsinyasi] = useState(false);
  const [vendor, setVendor] = useState<VendorOption | null>(null);
  const [regularStockMap, setRegularStockMap] = useState<Record<number, number>>({});
  // Stok konsinyasi per vendor: { vendorId: { partId: qty } }.
  const [vcStockByVendor, setVcStockByVendor] = useState<
    Record<number, Record<number, number>>
  >({});

  const [selectedQty, setSelectedQty] = useState("");
  const [items, setItems] = useState<SpbItem[]>([]);

  const selectedPart = useMemo(
    () => partOptions.find((b) => String(b.id) === selectedPartId),
    [partOptions, selectedPartId],
  );

  const loadProfileAndMaster = async () => {
    setMasterLoading(true);
    const {
      data: { user },
    } = await getSessionUser(supabase);

    if (!user) {
      toast.error("User tidak ditemukan.");
      setMasterLoading(false);
      return;
    }

    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("nama, cabang_id, cabang:cabang_id(nama_cabang)")
      .eq("id", user.id)
      .maybeSingle();

    if (profileError) {
      toast.error(profileError.message);
    }

    if (profile?.nama) {
      setPicGmi(profile.nama);
    }
    let resolvedGudang = "";
    if ((profile as any)?.cabang?.nama_cabang) {
      resolvedGudang = (profile as any).cabang.nama_cabang;
    }
    if (profile?.cabang_id) {
      setCabangId(profile.cabang_id);

      if (!resolvedGudang) {
        const { data: cabangData } = await supabase
          .from("cabang")
          .select("nama_cabang")
          .eq("id", profile.cabang_id)
          .maybeSingle();
        resolvedGudang = cabangData?.nama_cabang || "";
      }
    }

    // Fetch template tanda tangan lepas dari ada/tidaknya cabang_id user --
    // sebelumnya ini nyangkut di dalam blok `if (profile?.cabang_id)` sehingga
    // dropdown-nya kosong total kalau user belum punya cabang_id.
    const tplRes = await getStockOutApprovalTemplates(
      "spb",
      profile?.cabang_id || undefined,
    );
    if (tplRes.error) {
      toast.error(tplRes.error);
    } else {
      setApprovalTemplates((tplRes.data || []) as ApprovalTemplateOption[]);
    }

    setGudang(resolvedGudang);

    if (profile?.cabang_id) {
      const { data: stockData } = await supabase
        .from("stock")
        .select("part_id, qty")
        .eq("cabang_id", profile.cabang_id);

      const mapped = ((stockData || []) as StockRow[]).reduce(
        (acc, row) => {
          acc[row.part_id] = row.qty;
          return acc;
        },
        {} as Record<number, number>,
      );
      setRegularStockMap(mapped);
    }

    setMasterLoading(false);
  };

  // Stok titipan vendor yang dipilih di panel Tambah Item (sekali per vendor).
  useEffect(() => {
    if (!vendor || !cabangId || vcStockByVendor[vendor.id]) return;
    const vendorId = vendor.id;
    supabase
      .from("vendor_consignment_stock")
      .select("part_id, qty")
      .eq("vendor_id", vendorId)
      .eq("cabang_id", cabangId)
      .then(({ data }) => {
        const mapped = ((data || []) as StockRow[]).reduce(
          (acc, row) => {
            acc[row.part_id] = row.qty;
            return acc;
          },
          {} as Record<number, number>,
        );
        setVcStockByVendor((prev) => ({ ...prev, [vendorId]: mapped }));
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vendor?.id, cabangId]);

  const stockOf = (
    partId: number,
    konsinyasi: boolean,
    vendorId: number | null | undefined,
  ) =>
    konsinyasi
      ? (vendorId ? vcStockByVendor[vendorId]?.[partId] : undefined) ?? 0
      : regularStockMap[partId] ?? 0;

  // Ganti sumber barang hanya mempengaruhi item yang akan ditambahkan;
  // item yang sudah ada di daftar tetap dengan sumbernya masing-masing.
  const switchMode = (konsinyasi: boolean) => {
    if (konsinyasi === isKonsinyasi) return;
    setIsKonsinyasi(konsinyasi);
    setSelectedPartId("");
  };

  useEffect(() => {
    loadProfileAndMaster();
  }, []);

  useEffect(() => {
    const fetchPartOptions = async () => {
      if (!partPickerOpen) return;

      setPartLoading(true);
      const keyword = partSearch.trim();
      if (isKonsinyasi) {
        if (!vendor || !cabangId) {
          setPartOptions([]);
          setPartLoading(false);
          return;
        }
        let kq = supabase
          .from("vendor_consignment_stock")
          .select("barang!inner(id, part_number, part_name, part_satuan)")
          .eq("vendor_id", vendor.id)
          .eq("cabang_id", cabangId)
          .gt("qty", 0)
          .limit(15);
        if (keyword) {
          kq = kq.or(`part_number.ilike.${orIlikePrefixPattern(keyword)},part_name.ilike.${orIlikePattern(keyword)}`, {
            referencedTable: "barang",
          });
        }
        const { data, error } = await kq;
        if (error) toast.error(error.message);
        setPartOptions(
          (data || []).map((r: any) => (Array.isArray(r.barang) ? r.barang[0] : r.barang)) as Barang[],
        );
        setPartLoading(false);
        return;
      }
      let query = supabase
        .from("barang")
        .select("id, part_number, part_name, part_satuan")
        .is("deleted_at", null)
        .order("part_name", { ascending: true })
        .limit(15);

      if (keyword) {
        // part_number: prefix match saja (bukan "mengandung di mana saja"),
        // supaya cari "14L-0135" tidak nyangkut ke kode lain yang sekadar
        // mengandung "14L-0135" di tengah/akhir string.
        query = query.or(
          `part_number.ilike.${orIlikePrefixPattern(keyword)},part_name.ilike.${orIlikePattern(keyword)}`,
        );
      }

      const { data, error } = await query;
      if (error) {
        toast.error(error.message);
        setPartOptions([]);
      } else {
        const results = (data || []) as Barang[];
        if (keyword) {
          // exact match part_number diutamakan tampil paling atas
          results.sort((a, b) => {
            const aExact = a.part_number.toLowerCase() === keyword.toLowerCase() ? 0 : 1;
            const bExact = b.part_number.toLowerCase() === keyword.toLowerCase() ? 0 : 1;
            if (aExact !== bExact) return aExact - bExact;
            return a.part_name.localeCompare(b.part_name);
          });
        }
        setPartOptions(results);
      }
      setPartLoading(false);
    };

    fetchPartOptions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partPickerOpen, partSearch, supabase, isKonsinyasi, vendor?.id, cabangId]);

  useEffect(() => {
    const fetchTemplateSteps = async () => {
      if (!approvalTemplateId) {
        setTemplateSteps([]);
        return;
      }
      setTemplateStepsLoading(true);
      const res = await getApprovalTemplateSteps(Number(approvalTemplateId));
      if (res.error) {
        toast.error(res.error);
        setTemplateSteps([]);
      } else {
        setTemplateSteps(res.data as unknown as ApprovalTemplateStep[]);
      }
      setTemplateStepsLoading(false);
    };

    fetchTemplateSteps();
  }, [approvalTemplateId]);

  useEffect(() => {
    const syncWidth = () => {
      if (!partTriggerRef.current) return;
      setPartPopoverWidth(partTriggerRef.current.getBoundingClientRect().width);
    };

    if (partPickerOpen) {
      syncWidth();
    }

    window.addEventListener("resize", syncWidth);
    return () => window.removeEventListener("resize", syncWidth);
  }, [partPickerOpen]);

  const addItem = () => {
    if (!selectedPart) {
      toast.error("Pilih part terlebih dahulu.");
      return;
    }

    const qty = Number(selectedQty);
    if (!qty || qty <= 0) {
      toast.error("Qty harus lebih dari 0.");
      return;
    }

    if (isKonsinyasi && !vendor) {
      toast.error("Pilih vendor konsinyasi terlebih dahulu.");
      return;
    }

    const newItem: SpbItem = {
      part_id: selectedPart.id,
      dtl_spb_part_number: selectedPart.part_number,
      dtl_spb_part_name: selectedPart.part_name,
      dtl_spb_part_satuan: selectedPart.part_satuan,
      dtl_spb_qty: qty,
      dtl_spb_is_consignment: isKonsinyasi,
      dtl_spb_vendor_id: isKonsinyasi ? vendor!.id : null,
      vendor_name: isKonsinyasi ? vendor!.vendor_name : null,
    };

    if (items.some((i) => itemKey(i) === itemKey(newItem))) {
      toast.error(
        isKonsinyasi
          ? "Part dari vendor konsinyasi ini sudah ada di daftar."
          : "Part dari Stok GMI sudah ada di daftar.",
      );
      return;
    }

    const available = stockOf(selectedPart.id, isKonsinyasi, vendor?.id);
    if (isKonsinyasi && qty > available) {
      toast.error(`Stok konsinyasi ${selectedPart.part_number} hanya ${available}.`);
      return;
    }

    setItems((prev) => [...prev, newItem]);

    setSelectedPartId("");
    setSelectedQty("");
  };

  const removeItem = (key: string) => {
    setItems((prev) => prev.filter((i) => itemKey(i) !== key));
  };

  const onSubmit = async () => {
    if (!spbNo) return toast.error("Kode SPB belum tersedia.");
    if (!spbTanggal) return toast.error("Tanggal SPB wajib diisi.");
    if (!section.trim()) return toast.error("Section wajib diisi.");
    if (!picPpa.trim()) return toast.error("PIC PPA wajib diisi.");
    if (!unit) return toast.error("Kode Unit wajib dipilih.");
    if (!hm || Number(hm) <= 0) return toast.error("HM harus lebih dari 0.");
    if (!items.length) return toast.error("Tambahkan minimal 1 item.");
    if (!approvalTemplateId)
      return toast.error("Template tanda tangan wajib dipilih.");

    setLoading(true);

    const res = await createSpb({
      spb_no: spbNo,
      approval_template_id: Number(approvalTemplateId),
      spb_tanggal: toYmdLocal(spbTanggal),
      spb_no_wo: noWo || undefined,
      spb_section: section,
      spb_pic_gmi: picGmi,
      spb_pic_ppa: picPpa,
      spb_kode_unit: unit.kode_unit,
      spb_hm: Number(hm),
      spb_problem_remark: remark || undefined,
      spb_gudang: gudang || undefined,
      cabang_id: cabangId || undefined,
      items: items.map((i) => ({
        part_id: i.part_id,
        dtl_spb_part_number: i.dtl_spb_part_number,
        dtl_spb_part_name: i.dtl_spb_part_name,
        dtl_spb_part_satuan: i.dtl_spb_part_satuan,
        dtl_spb_qty: i.dtl_spb_qty,
        dtl_spb_is_consignment: i.dtl_spb_is_consignment,
        dtl_spb_vendor_id: i.dtl_spb_vendor_id,
      })),
    });

    setLoading(false);

    if (res.error) {
      toast.error(res.error);
      return;
    }

    toast.success("SPB berhasil dibuat.");
    router.push("/spb");
  };

  return (
    <Content
      title="Buat SPB"
      description="Surat Pengeluaran Barang"
      cardAction={
        <Button variant="outline" asChild>
          <Link href="/spb">
            <ArrowLeft className="h-4 w-4" />
            Kembali
          </Link>
        </Button>
      }
    >
      <div className="space-y-6">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="space-y-2">
            <Label>No SPB</Label>
            <Input value={spbNo} onChange={(e) => setSpbNo(e.target.value)} />
          </div>

          <div className="space-y-2">
            <Label>Tanggal SPB</Label>
            <DatePicker value={spbTanggal} onChange={setSpbTanggal} />
          </div>

          <div className="space-y-2">
            <Label>Gudang</Label>
            <Input
              value={gudang}
              onChange={(e) => setGudang(e.target.value)}
              disabled
            />
          </div>

          <div className="space-y-2">
            <Label>Template Tanda Tangan</Label>
            <Select
              value={approvalTemplateId}
              onValueChange={setApprovalTemplateId}
            >
              <SelectTrigger>
                <SelectValue placeholder="Pilih template tanda tangan" />
              </SelectTrigger>
              <SelectContent>
                {approvalTemplates.map((tpl) => (
                  <SelectItem key={tpl.id} value={String(tpl.id)}>
                    {tpl.name}
                    {tpl.cabang_id ? " (Site)" : " (Global)"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!masterLoading && approvalTemplates.length === 0 && (
              <p className="text-xs text-destructive">
                Belum ada template tanda tangan untuk cabang ini. Minta
                moderator/admin membuat template dulu di halaman{" "}
                <Link href="/approval-templates" className="underline">
                  Approval Templates
                </Link>{" "}
                (type &quot;Stock Out - SPB&quot;).
              </p>
            )}
          </div>

          {approvalTemplateId && (
            <div className="space-y-2 md:col-span-2">
              <Label className="text-xs text-muted-foreground">
                Slot Tanda Tangan dari Template Ini
              </Label>
              <div className="rounded-md border border-input bg-muted/30 p-3">
                {templateStepsLoading ? (
                  <p className="text-xs text-muted-foreground">Memuat...</p>
                ) : templateSteps.length === 0 ? (
                  <p className="text-xs italic text-muted-foreground">
                    Template ini belum punya step tanda tangan.
                  </p>
                ) : (
                  <ul className="space-y-1.5 text-xs">
                    {templateSteps.map((step, idx) => (
                      <li key={step.id} className="flex items-center gap-2">
                        <span className="font-semibold">{idx + 1}.</span>
                        <span className="font-medium">
                          {step.approver_type === "requester"
                            ? "Anda (Pembuat SPB)"
                            : step.profiles?.nama || "Belum ditentukan"}
                        </span>
                        <span className="text-muted-foreground">
                          dari{" "}
                          {step.approver_type === "requester"
                            ? gudang || "-"
                            : step.profiles?.cabang?.nama_cabang || "-"}
                        </span>
                        <span className="ml-auto rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-semibold uppercase text-muted-foreground">
                          {step.approver_type === "requester"
                            ? step.position_label || "Yang Menyerahkan"
                            : step.position_label || step.level}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <Label>No WO</Label>
            <Input value={noWo} onChange={(e) => setNoWo(e.target.value)} />
          </div>

          <div className="space-y-2">
            <Label>Section</Label>
            <Input
              value={section}
              onChange={(e) => setSection(e.target.value)}
            />
          </div>

          <div className="space-y-2">
            <Label>PIC GMI</Label>
            <Input
              value={picGmi}
              onChange={(e) => setPicGmi(e.target.value)}
              disabled
            />
          </div>

          <div className="space-y-2">
            <Label>PIC PPA</Label>
            <Input value={picPpa} onChange={(e) => setPicPpa(e.target.value)} />
          </div>

          <div className="space-y-2">
            <Label>Kode Unit</Label>
            <UnitPicker value={unit} onChange={setUnit} />
          </div>

          <div className="space-y-2">
            <Label>Tipe Unit</Label>
            <Input
              value={unit?.tipe_unit ?? ""}
              placeholder="Otomatis dari kode unit"
              readOnly
              disabled
            />
          </div>

          <div className="space-y-2">
            <Label>Brand</Label>
            <Input
              value={unit ? unit.brand || "-" : ""}
              placeholder="Otomatis dari kode unit"
              readOnly
              disabled
            />
          </div>

          <div className="space-y-2">
            <Label>HM</Label>
            <Input
              type="number"
              value={hm}
              onChange={(e) => setHm(e.target.value)}
            />
          </div>

          <div className="space-y-2 md:col-span-2">
            <Label>Problem / Remark</Label>
            <Textarea
              value={remark}
              onChange={(e) => setRemark(e.target.value)}
            />
          </div>
        </div>

        <div className="space-y-3 rounded-lg border p-4">
          <h3 className="text-sm font-semibold">Tambah Item</h3>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div>
              <Label>Sumber Barang</Label>
              <div className="mt-2 flex gap-2">
                <Button
                  type="button"
                  variant={isKonsinyasi ? "outline" : "default"}
                  className="flex-1"
                  onClick={() => switchMode(false)}
                >
                  Stok GMI
                </Button>
                <Button
                  type="button"
                  variant={isKonsinyasi ? "default" : "outline"}
                  className="flex-1"
                  onClick={() => switchMode(true)}
                >
                  Konsinyasi
                </Button>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                Sumber dipilih per item. 1 SPB boleh berisi item Stok GMI dan Konsinyasi sekaligus.
              </p>
            </div>

            <div>
              {isKonsinyasi && (
                <>
                  <Label>Vendor Konsinyasi</Label>
                  <div className="mt-2">
                    <VendorPicker
                      value={vendor}
                      onChange={(v) => {
                        setVendor(v);
                        setSelectedPartId("");
                      }}
                      stockCabangId={cabangId}
                      disabled={!cabangId}
                    />
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Item keluar dari stok titipan vendor ini dan nantinya direkonsil (BAST) sebagai dasar PO ke vendor.
                  </p>
                </>
              )}
            </div>

            <div>
              <Label>Pilih Part Number</Label>
              <div className="mt-2" ref={partTriggerRef}>
                <Popover open={partPickerOpen} onOpenChange={setPartPickerOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      role="combobox"
                      className="w-full justify-between font-normal"
                      disabled={masterLoading || (isKonsinyasi && !vendor)}
                    >
                      <span className="truncate">
                        {selectedPart
                          ? `${selectedPart.part_number} - ${selectedPart.part_name}`
                          : "Pilih part..."}
                      </span>
                      <ChevronsUpDown className="h-4 w-4 shrink-0 opacity-50" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent
                    className="p-0"
                    align="start"
                    style={
                      partPopoverWidth
                        ? { width: `${partPopoverWidth}px` }
                        : undefined
                    }
                  >
                    <div className="border-b p-2">
                      <Input
                        placeholder="Cari part number / part name..."
                        value={partSearch}
                        onChange={(e) => setPartSearch(e.target.value)}
                      />
                    </div>
                    <div className="max-h-64 overflow-y-auto p-1">
                      {partLoading ? (
                        <div className="p-3 text-sm text-muted-foreground">
                          Memuat data...
                        </div>
                      ) : partOptions.length === 0 ? (
                        <div className="p-3 text-sm text-muted-foreground">
                          Data tidak ditemukan.
                        </div>
                      ) : (
                        partOptions.map((part) => (
                          <button
                            key={part.id}
                            type="button"
                            className="w-full min-w-0 rounded-md px-2 py-2 text-left text-sm hover:bg-muted"
                            onClick={() => {
                              setSelectedPartId(String(part.id));
                              setPartPickerOpen(false);
                            }}
                          >
                            <div className="truncate font-medium">
                              {part.part_number}
                            </div>
                            <div className="truncate text-xs text-muted-foreground">
                              {part.part_name}
                            </div>
                          </button>
                        ))
                      )}
                    </div>
                  </PopoverContent>
                </Popover>
              </div>
            </div>

            <div>
              <Label>Qty</Label>
              <Input
                type="number"
                min={1}
                value={selectedQty}
                onChange={(e) => setSelectedQty(e.target.value)}
                className="mt-2"
              />
            </div>

            <div className="md:col-span-2 flex justify-end">
              <Button type="button" className="w-full" onClick={addItem}>
                <Plus className="h-4 w-4" /> Tambah
              </Button>
            </div>
          </div>
        </div>

        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            Stock saat ini mengacu ke lokasi user:{" "}
            <span className="font-medium text-foreground">{gudang || "-"}</span>
          </p>
          <div className="rounded-lg border overflow-auto">
            <Table className="table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-32">Part Number</TableHead>
                  <TableHead>Part Name</TableHead>
                  <TableHead className="w-48">Sumber</TableHead>
                  <TableHead className="w-20">Satuan</TableHead>
                  <TableHead className="w-20">Qty SPB</TableHead>
                  <TableHead className="w-40">
                    Stok Sumber ({gudang || "-"})
                  </TableHead>
                  <TableHead className="w-16">Aksi</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.length === 0 ? (
                  <TableRow>
                    <TableCell
                      colSpan={7}
                      className="text-center text-muted-foreground"
                    >
                      Belum ada item.
                    </TableCell>
                  </TableRow>
                ) : (
                  items.map((item) => (
                    <TableRow key={itemKey(item)}>
                      <TableCell
                        className="truncate"
                        title={item.dtl_spb_part_number}
                      >
                        {item.dtl_spb_part_number}
                      </TableCell>
                      <TableCell
                        className="truncate"
                        title={item.dtl_spb_part_name}
                      >
                        {item.dtl_spb_part_name}
                      </TableCell>
                      <TableCell>
                        {item.dtl_spb_is_consignment ? (
                          <span
                            className="inline-block max-w-full truncate rounded border border-violet-300 bg-violet-50 px-1.5 py-0.5 text-[11px] font-medium text-violet-700 dark:border-violet-800 dark:bg-violet-900/30 dark:text-violet-300"
                            title={`Konsinyasi · ${item.vendor_name ?? ""}`}
                          >
                            Konsinyasi · {item.vendor_name}
                          </span>
                        ) : (
                          <span className="inline-block rounded border border-border bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                            Stok GMI
                          </span>
                        )}
                      </TableCell>
                      <TableCell>{item.dtl_spb_part_satuan}</TableCell>
                      <TableCell>{item.dtl_spb_qty}</TableCell>
                      <TableCell>
                        {stockOf(item.part_id, item.dtl_spb_is_consignment, item.dtl_spb_vendor_id)}
                      </TableCell>
                      <TableCell>
                        <Button
                          size="icon"
                          variant="ghost"
                          onClick={() => removeItem(itemKey(item))}
                        >
                          <Trash2 className="h-4 w-4 text-destructive" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </div>

        <div className="flex justify-end gap-2">
          <Button variant="outline" asChild>
            <Link href="/spb">Batal</Link>
          </Button>
          <Button onClick={onSubmit} disabled={loading || masterLoading}>
            {loading ? "Menyimpan..." : "Simpan SPB"}
          </Button>
        </div>
      </div>
    </Content>
  );
}
